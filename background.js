// Command Panel — service worker.
// Tab registry + deep-discussion orchestrator.

import {
  getSettings,
  getTopic,
  appendTurn,
  appendRound,
  updateWorkerReply,
  updateModeratorOutput,
  finishRound,
  finishTurn,
  setTopicStatus,
  isCancelRequested,
} from './storage.js';

// ─── Provider table ─────────────────────────────────────────────────────

const PROVIDERS = [
  { id: 'chatgpt', label: 'ChatGPT', match: /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//, contentScript: 'content-chatgpt.js' },
  { id: 'claude', label: 'Claude', match: /^https:\/\/claude\.ai\//, contentScript: 'content-claude.js' },
  { id: 'gemini', label: 'Gemini', match: /^https:\/\/gemini\.google\.com\//, contentScript: 'content-gemini.js' },
  { id: 'comet', label: 'Comet (Perplexity)', match: /^https:\/\/(www\.)?perplexity\.ai\//, contentScript: 'content-comet.js' },
];

function detectProvider(url) {
  if (!url) return null;
  return PROVIDERS.find((p) => p.match.test(url)) || null;
}

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});

// ─── Service worker keep-alive ──────────────────────────────────────────
// MV3 service workers are unloaded after ~30s of inactivity. That kills any
// long-running orchestration mid-flow. Two defenses:
//
//   1. A 25s alarm wakes the SW periodically. Alarms persist across SW
//      restarts and survive Chrome quitting if the alarm has fired since.
//   2. A long-lived `chrome.runtime.connect` port from the panel keeps the
//      SW alive for as long as the port is open. This covers the panel-open
//      case which is when most discussions happen.
//
// Together these cut the "ran fine in dev, dies in production" failure mode
// significantly. They don't help if the user closes the panel mid-flow AND
// the alarm fires too late — but most flows complete in <2 alarm cycles.

chrome.alarms.create('keepalive', { periodInMinutes: 0.4 }); // 24s
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'keepalive') {
    // Touch storage to ensure the SW does some work; this also catches any
    // stale state Chrome might have purged.
    chrome.storage.local.get(null, () => void chrome.runtime.lastError);
  }
});

// Track open ports from panel(s) so we can broadcast over them too if needed.
const _panelPorts = new Set();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'command-panel') return;
  _panelPorts.add(port);
  port.onDisconnect.addListener(() => _panelPorts.delete(port));
});

// Notify the panel whenever the AI-tab landscape changes so the registry +
// role plan stay live (no manual Refresh).
function notifyRegistryChanged() {
  chrome.runtime.sendMessage({ type: 'registry_changed' }).catch(() => {});
}
chrome.tabs.onCreated.addListener((tab) => {
  if (detectProvider(tab.url)) notifyRegistryChanged();
});
chrome.tabs.onRemoved.addListener(() => notifyRegistryChanged());
chrome.tabs.onUpdated.addListener((_id, changeInfo, tab) => {
  // Only ping when the URL or title meaningfully changed.
  if (changeInfo.url || changeInfo.title) {
    if (detectProvider(tab.url)) notifyRegistryChanged();
  }
});

// ─── Tab registry ───────────────────────────────────────────────────────

async function buildRegistry() {
  const tabs = await chrome.tabs.query({});
  const entries = [];
  for (const tab of tabs) {
    const provider = detectProvider(tab.url);
    if (!provider) continue;
    entries.push({
      tabId: tab.id,
      windowId: tab.windowId,
      provider: provider.id,
      label: provider.label,
      title: tab.title,
      url: tab.url,
      lastAccessed: tab.lastAccessed || 0,
    });
  }
  entries.sort((a, b) => b.lastAccessed - a.lastAccessed);
  const counts = {};
  for (const e of entries) {
    counts[e.provider] = (counts[e.provider] || 0) + 1;
    e.alias = counts[e.provider] === 1 ? e.provider : `${e.provider}-${counts[e.provider]}`;
  }
  return entries;
}

// Pick worker + moderator from a registry list.
//   - Moderator preference: claude > chatgpt > gemini (per spec).
//   - Workers: every other tab.
//   - Special case: only 1 tab => that tab is the sole worker, no moderator.
//   - Special case: 0 tabs => return nulls (caller errors).
function planRoles(registry, settingsTarget = '@auto') {
  if (registry.length === 0) return { workers: [], moderator: null };
  if (registry.length === 1) return { workers: [registry[0]], moderator: null };

  let modIndex = -1;
  if (settingsTarget && settingsTarget !== '@auto') {
    const targetAlias = settingsTarget.replace(/^@/, '');
    modIndex = registry.findIndex((e) => e.alias === targetAlias);
  }
  if (modIndex < 0) {
    // Prefer Comet (Perplexity) when present — it has native @tab references
    // which lets the controller read worker tabs without us scraping their DOM.
    const order = ['comet', 'claude', 'chatgpt', 'gemini'];
    for (const provider of order) {
      modIndex = registry.findIndex((e) => e.provider === provider);
      if (modIndex >= 0) break;
    }
  }
  if (modIndex < 0) modIndex = 0;
  const moderator = registry[modIndex];
  const workers = registry.filter((_, i) => i !== modIndex);
  return { workers, moderator };
}

// ─── Content-script bridge ──────────────────────────────────────────────

// Hard timeout that wraps any Chrome promise. If the tab API itself hangs
// (e.g. a tab in a weird state, a bug in the AI page), we still recover.
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label}: timeout after ${ms}ms`)), ms)
    ),
  ]);
}

async function sendToContentScript(tabId, message) {
  // Pre-flight: confirm the tab still exists and is on a known AI URL.
  let tab;
  try {
    tab = await withTimeout(chrome.tabs.get(tabId), 5000, `chrome.tabs.get(${tabId})`);
  } catch (e) {
    throw new Error(`AI tab #${tabId} no longer exists or unresponsive (was it closed?). Start a new topic to bind to current tabs.`);
  }
  if (!tab) throw new Error(`AI tab #${tabId} not found.`);
  const provider = detectProvider(tab.url);
  if (!provider) {
    throw new Error(`AI tab #${tabId} is no longer on an AI URL (got "${tab.url}").`);
  }

  // The actual message roundtrip — short prompts complete in <1s,
  // send_prompt with a long moderator prompt takes up to ~10s in the
  // content script's own deadline, so 30s is generous but safe.
  try {
    return await withTimeout(
      chrome.tabs.sendMessage(tabId, message),
      30000,
      `sendMessage to tab ${tabId}`
    );
  } catch (e) {
    if (!/Receiving end does not exist/i.test(e.message || '')) throw e;
    // Page loaded before extension installed, or content script crashed.
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [provider.contentScript],
    });
    return await withTimeout(
      chrome.tabs.sendMessage(tabId, message),
      30000,
      `sendMessage retry to tab ${tabId}`
    );
  }
}

// Poll a tab until its latest assistant message stabilizes.
//   onProgress(text, done) — called on each tick where text changed
//   shouldAbort() — optional async predicate; when true, polling throws 'cancelled'
//   minNewMessages — only accept text from a NEW assistant message added after
//                    we sent the prompt. Required to dodge the "stale prior
//                    reply read as current reply" race when the chat already
//                    had history.
async function pollUntilDone(tabId, onProgress, timeoutMs, shouldAbort, requiredCount = 0) {
  const start = Date.now();
  let lastText = '';
  let stableDoneCount = 0;
  while (Date.now() - start < timeoutMs) {
    if (shouldAbort && (await shouldAbort())) {
      throw new Error('cancelled');
    }
    const res = await sendToContentScript(tabId, { type: 'read_latest' });
    if (!res?.ok) throw new Error(res?.error || 'read failed');

    // Reject stale reads: the new assistant message hasn't appeared yet.
    // (Count only checked if requiredCount > 0; a fresh chat has count=0
    // initially and that's fine.)
    const countOK = (res.count ?? 0) >= requiredCount;
    if (!countOK) {
      // New message hasn't materialized — wait and retry.
      await sleep(800);
      continue;
    }

    if (res.text && res.text !== lastText) {
      lastText = res.text;
      stableDoneCount = 0;
      onProgress?.(res.text, false);
    } else if (res.done) {
      stableDoneCount++;
    }
    if (res.done && stableDoneCount >= 2 && res.text) {
      onProgress?.(res.text, true);
      return res.text;
    }
    await sleep(800);
  }
  if (lastText) {
    onProgress?.(lastText, true);
    return lastText; // soft timeout: at least we got something
  }
  throw new Error('timeout: no reply received');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Moderator prompt building + parsing ────────────────────────────────

const MODERATOR_SYSTEM = `You are a discussion moderator. Multiple AI assistants are debating a single question. Your job is to identify what they agree on, what they really disagree on, and either propose tailored follow-ups for each AI or call the discussion done.

Reply ONLY in this exact XML format. No prose outside tags. No commentary.

<consensus>共識點，列點。若無，寫"無"。</consensus>
<disagreement>實質分歧點（不是表達差異），列點。若無，寫"無"。</disagreement>
<followup target="@alias">針對該 AI 觀點的具體追問，一句話</followup>
<followup target="@alias">...</followup>
<status>CONTINUE</status>

When the discussion has converged OR you have reached the final round, output instead:
<status>DONE</status>
<final>完整整合答案。包含使用者的原問題、最終結論、保留的合理分歧。</final>`;

function buildModeratorPrompt({ originalQuestion, workerReplies, roundIndex, isFinalRound }) {
  const lines = [];
  lines.push(MODERATOR_SYSTEM);
  lines.push('');
  lines.push(`ORIGINAL QUESTION:`);
  lines.push(originalQuestion);
  lines.push('');
  lines.push(`ROUND ${roundIndex + 1} RESPONSES:`);
  for (const [alias, reply] of Object.entries(workerReplies)) {
    if (reply.status === 'error') {
      lines.push(`@${alias}: [error: ${reply.error || 'unknown'}] (skip this AI)`);
    } else {
      lines.push(`@${alias}:`);
      lines.push(reply.text || '(empty)');
    }
    lines.push('');
  }
  if (isFinalRound) {
    lines.push(`This is the FINAL round. Output <status>DONE</status> with <final>...</final> regardless of convergence.`);
  }
  return lines.join('\n');
}

// Extract XML-ish tags from moderator's free-form reply.
function parseModeratorOutput(raw) {
  const out = {
    consensus: '',
    disagreement: '',
    followups: {},
    decision: null,
    finalText: null,
  };

  const grab = (tag) => {
    const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i');
    const m = raw.match(re);
    return m ? m[1].trim() : '';
  };

  out.consensus = grab('consensus');
  out.disagreement = grab('disagreement');

  const status = grab('status').toUpperCase();
  if (status.includes('DONE')) out.decision = 'DONE';
  else if (status.includes('CONTINUE')) out.decision = 'CONTINUE';

  const finalText = grab('final');
  if (finalText) out.finalText = finalText;

  // Multiple <followup target="@xxx">...</followup>
  const fRe = /<followup\s+target=["']?@?([\w-]+)["']?\s*>([\s\S]*?)<\/followup>/gi;
  let m;
  while ((m = fRe.exec(raw)) !== null) {
    out.followups[m[1].toLowerCase()] = m[2].trim();
  }

  return out;
}

// ─── Orchestrator: deep discussion turn ─────────────────────────────────

async function broadcastEvent(event) {
  // Best-effort. Panel may not be open.
  chrome.runtime.sendMessage({ type: 'topic_event', ...event }).catch(() => {});
}

async function runDeepDiscussionTurn(topicId, prompt) {
  const settings = await getSettings();
  const maxRounds = settings.maxRoundsPerTurn || 3;
  const stepTimeout = settings.stepTimeoutMs || 180_000;

  const topic = await getTopic(topicId);
  if (!topic) throw new Error('topic not found');
  if (topic.status === 'running') {
    console.warn('[CommandPanel] topic already running, skipping double-start', topicId);
    return;
  }

  const workers = Object.entries(topic.aiSessions)
    .filter(([_, s]) => s.role === 'worker')
    .map(([alias, s]) => ({ alias, ...s }));
  const moderatorEntry = Object.entries(topic.aiSessions).find(
    ([_, s]) => s.role === 'moderator'
  );
  const moderator = moderatorEntry
    ? { alias: moderatorEntry[0], ...moderatorEntry[1] }
    : null;

  if (workers.length === 0) {
    throw new Error('No worker AI tabs available.');
  }

  const turn = await appendTurn(topicId, prompt, workers.map((w) => w.alias));
  await setTopicStatus(topicId, 'running');
  await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_started' });

  let prevModeratorOutput = null;

  try {
    for (let roundIdx = 0; roundIdx < maxRounds; roundIdx++) {
      if (await isCancelRequested(topicId)) {
        await setTopicStatus(topicId, 'cancelled');
        await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
        return;
      }
      await appendRound(topicId, turn.index, workers.map((w) => w.alias));
      await broadcastEvent({ topicId, turnIndex: turn.index, roundIndex: roundIdx, kind: 'round_started' });

      // Build per-worker prompts for this round.
      const promptsByWorker = {};
      if (roundIdx === 0) {
        for (const w of workers) promptsByWorker[w.alias] = prompt;
      } else {
        for (const w of workers) {
          const followup = prevModeratorOutput?.followups?.[w.alias];
          promptsByWorker[w.alias] = buildWorkerFollowupPrompt({
            originalQuestion: prompt,
            consensus: prevModeratorOutput?.consensus,
            disagreement: prevModeratorOutput?.disagreement,
            followup,
          });
        }
      }

      // Spread + collect, in parallel.
      await Promise.all(
        workers.map(async (w) => {
          await updateWorkerReply(topicId, turn.index, roundIdx, w.alias, { status: 'sending' });
          await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });
          try {
            // Snapshot assistant-message count BEFORE sending so polling can
            // wait for a NEW message (not pick up the previous turn's reply).
            const before = await sendToContentScript(w.tabId, { type: 'read_latest' });
            const countBefore = before?.count ?? 0;

            const sendRes = await sendToContentScript(w.tabId, {
              type: 'send_prompt',
              text: promptsByWorker[w.alias],
            });
            if (!sendRes?.ok) throw new Error(sendRes?.error || 'send failed');
            await updateWorkerReply(topicId, turn.index, roundIdx, w.alias, { status: 'reading' });
            const text = await pollUntilDone(
              w.tabId,
              async (t, done) => {
                await updateWorkerReply(topicId, turn.index, roundIdx, w.alias, {
                  status: done ? 'done' : 'reading',
                  text: t,
                });
                await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });
              },
              stepTimeout,
              () => isCancelRequested(topicId),
              countBefore + 1
            );
            await updateWorkerReply(topicId, turn.index, roundIdx, w.alias, {
              status: 'done',
              text,
            });
          } catch (e) {
            await updateWorkerReply(topicId, turn.index, roundIdx, w.alias, {
              status: 'error',
              error: e?.message || String(e),
            });
          }
          await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });
        })
      );

      // Moderate.
      const turnNow = await getTopic(topicId);
      const round = turnNow.turns[turn.index].rounds[roundIdx];

      if (!moderator) {
        // No moderator: take the longest worker reply as the "final".
        let final = '';
        for (const r of Object.values(round.worker_replies)) {
          if (r.status === 'done' && (r.text || '').length > final.length) final = r.text;
        }
        await updateModeratorOutput(topicId, turn.index, roundIdx, {
          status: 'done',
          decision: 'DONE',
          finalText: final || '(no usable replies)',
        });
        await finishRound(topicId, turn.index, roundIdx);
        await finishTurn(topicId, turn.index, final || '(no usable replies)');
        await setTopicStatus(topicId, 'done');
        await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
        return;
      }

      const isFinalRound = roundIdx === maxRounds - 1;
      const moderatorPrompt = buildModeratorPrompt({
        originalQuestion: prompt,
        workerReplies: round.worker_replies,
        roundIndex: roundIdx,
        isFinalRound,
      });

      await updateModeratorOutput(topicId, turn.index, roundIdx, { status: 'running' });
      await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });

      let moderatorRaw = '';
      try {
        const before = await sendToContentScript(moderator.tabId, { type: 'read_latest' });
        const countBefore = before?.count ?? 0;

        const sendRes = await sendToContentScript(moderator.tabId, {
          type: 'send_prompt',
          text: moderatorPrompt,
        });
        if (!sendRes?.ok) throw new Error(sendRes?.error || 'moderator send failed');
        moderatorRaw = await pollUntilDone(
          moderator.tabId,
          async (t, done) => {
            await updateModeratorOutput(topicId, turn.index, roundIdx, {
              status: done ? 'done' : 'running',
              raw: t,
            });
            await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });
          },
          stepTimeout,
          () => isCancelRequested(topicId),
          countBefore + 1
        );
      } catch (e) {
        await updateModeratorOutput(topicId, turn.index, roundIdx, {
          status: 'error',
          error: e?.message || String(e),
        });
        await finishRound(topicId, turn.index, roundIdx);
        await setTopicStatus(topicId, 'error', e?.message);
        await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
        return;
      }

      const parsed = parseModeratorOutput(moderatorRaw);
      await updateModeratorOutput(topicId, turn.index, roundIdx, {
        status: 'done',
        raw: moderatorRaw,
        consensus: parsed.consensus,
        disagreement: parsed.disagreement,
        followups: parsed.followups,
        decision: parsed.decision || (isFinalRound ? 'DONE' : 'CONTINUE'),
        finalText: parsed.finalText,
      });
      await finishRound(topicId, turn.index, roundIdx);
      await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });

      prevModeratorOutput = parsed;

      // Decide: stop or continue.
      const decision = parsed.decision || (isFinalRound ? 'DONE' : 'CONTINUE');
      if (decision === 'DONE' || isFinalRound) {
        const finalText =
          parsed.finalText ||
          // If moderator said DONE but didn't provide final, fall back to consensus.
          [parsed.consensus, parsed.disagreement].filter(Boolean).join('\n\n') ||
          moderatorRaw;
        await finishTurn(topicId, turn.index, finalText);
        await setTopicStatus(topicId, 'done');
        await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
        return;
      }
      // else: CONTINUE -> next round
    }
  } catch (e) {
    await setTopicStatus(topicId, 'error', e?.message || String(e));
    await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
    throw e;
  }
}

// ─── Agentic orchestrator ───────────────────────────────────────────────
// The controller AI tab decides every step. We execute its commands and feed
// the results back as the next user message. Loops until the controller
// emits <final>...</final> or we hit a hard turn limit.

const FRESH_CHAT_URLS = {
  chatgpt: 'https://chatgpt.com/',
  claude: 'https://claude.ai/new',
  gemini: 'https://gemini.google.com/app',
  comet: 'https://www.perplexity.ai/',
};

// Navigate a tab to its provider's "new chat" URL and wait for the page +
// content script to settle. Returns when send_prompt is ready to call.
async function prepareFreshChat(tabId) {
  const tab = await withTimeout(chrome.tabs.get(tabId), 5000, 'tabs.get');
  const provider = detectProvider(tab.url);
  if (!provider) throw new Error(`Tab #${tabId} is not on an AI URL.`);
  const freshUrl = FRESH_CHAT_URLS[provider.id];
  if (!freshUrl) throw new Error(`No fresh-chat URL for ${provider.id}`);

  await chrome.tabs.update(tabId, { url: freshUrl });

  // Wait for navigation complete.
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(`tab ${tabId} navigation timeout`));
    }, 20000);
    const listener = (id, change) => {
      if (id === tabId && change.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(listener);
        clearTimeout(timeout);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });

  // Give content script a moment to register its message listener.
  await sleep(800);

  // Verify it responds.
  for (let i = 0; i < 10; i++) {
    try {
      const r = await sendToContentScript(tabId, { type: 'ping' });
      if (r?.ok) return;
    } catch (_) {}
    await sleep(500);
  }
  throw new Error(`Content script on tab ${tabId} did not respond after fresh-chat nav.`);
}

function buildAgenticSystemPrompt({ question, workers }) {
  const workerList = workers.map((w) => `  - @${w.alias} (${w.provider})`).join('\n');
  return `You are an orchestrator coordinating multiple AI assistants to answer a user's question.

USER QUESTION:
"${question}"

AVAILABLE WORKERS:
${workerList}

YOUR AVAILABLE TOOLS — embed these XML tags in your reply to issue commands:

<ask target="@alias">prompt to send</ask>
  Sends a new prompt to that worker's chat and returns the worker's reply text.
  You can include multiple <ask> tags in one turn — they execute in parallel.

<read target="@alias"/>
  Reads the worker's latest assistant message without sending anything new
  (useful if a previous ask is suspected stale).

<final>your final integrated answer for the user</final>
  Ends the discussion and outputs the final answer. The user only sees this.

WORKFLOW:
1. Decide which worker(s) to ask, and what to ask each.
2. Issue the <ask> tags. I will execute them in parallel and reply with the
   results in my next message.
3. Read my reply, decide the next step. You can issue more <ask> tags to
   probe disagreements, request clarifications, or get additional opinions.
4. When you've heard enough, output <final>...</final>.

CONSTRAINTS:
- Maximum 8 turns of dialogue between you and me. Plan for convergence.
- If a worker returns an error (e.g., "tab closed"), skip it and proceed
  with the others — do not retry indefinitely.
- Keep YOUR replies short and command-focused. Do not narrate at length;
  the commands are what matter.

Begin: issue your first batch of <ask> commands.`;
}

function parseAgenticOutput(raw) {
  const out = { asks: [], reads: [], finalText: null };
  const askRe = /<ask\s+target=["']?@?([\w-]+)["']?\s*>([\s\S]*?)<\/ask>/gi;
  const readRe = /<read\s+target=["']?@?([\w-]+)["']?\s*\/?>(?:\s*<\/read>)?/gi;
  const finalRe = /<final>([\s\S]*?)<\/final>/i;
  let m;
  while ((m = askRe.exec(raw)) !== null) {
    out.asks.push({ alias: m[1].toLowerCase(), prompt: m[2].trim() });
  }
  while ((m = readRe.exec(raw)) !== null) {
    out.reads.push({ alias: m[1].toLowerCase() });
  }
  const f = raw.match(finalRe);
  if (f) out.finalText = f[1].trim();
  return out;
}

function formatToolResults(results) {
  const lines = [];
  lines.push('TOOL RESULTS:');
  lines.push('');
  for (const r of results) {
    if (r.kind === 'ask') {
      if (r.error) {
        lines.push(`@${r.alias} (ask) — ERROR: ${r.error}`);
      } else {
        lines.push(`@${r.alias} (ask) — replied:`);
        lines.push(r.text || '(empty)');
      }
    } else if (r.kind === 'read') {
      if (r.error) {
        lines.push(`@${r.alias} (read) — ERROR: ${r.error}`);
      } else {
        lines.push(`@${r.alias} (read) — current message:`);
        lines.push(r.text || '(empty)');
      }
    }
    lines.push('');
  }
  lines.push('Decide your next step.');
  return lines.join('\n');
}

async function runAgenticTurn(topicId, userPrompt) {
  const settings = await getSettings();
  const stepTimeout = settings.stepTimeoutMs || 180_000;
  const maxTurns = settings.maxAgenticTurns || 8;

  const topic = await getTopic(topicId);
  if (!topic) throw new Error('topic not found');
  if (topic.status === 'running') {
    console.warn('[CommandPanel] topic already running, skipping double-start', topicId);
    return;
  }

  const workers = Object.entries(topic.aiSessions)
    .filter(([_, s]) => s.role === 'worker')
    .map(([alias, s]) => ({ alias, ...s }));
  const controllerEntry = Object.entries(topic.aiSessions).find(
    ([_, s]) => s.role === 'moderator'
  );
  const controller = controllerEntry
    ? { alias: controllerEntry[0], ...controllerEntry[1] }
    : null;

  if (!controller) throw new Error('Agentic mode requires a moderator/controller tab. Pick one in the dropdown.');
  if (workers.length === 0) throw new Error('No worker tabs available for agentic mode.');

  const turn = await appendTurn(topicId, userPrompt, workers.map((w) => w.alias));
  await setTopicStatus(topicId, 'running');
  await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_started' });

  try {
    // 1. Fresh chat for the controller (per spec, option b).
    await prepareFreshChat(controller.tabId);

    // 2. Initial system + question prompt.
    let nextControllerInput = buildAgenticSystemPrompt({
      question: userPrompt,
      workers,
    });

    for (let turnIdx = 0; turnIdx < maxTurns; turnIdx++) {
      if (await isCancelRequested(topicId)) {
        await setTopicStatus(topicId, 'cancelled');
        await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
        return;
      }

      // Use the existing round/moderator_output schema to render UI consistently.
      await appendRound(topicId, turn.index, workers.map((w) => w.alias));
      const roundIdx = turnIdx;
      await broadcastEvent({ topicId, turnIndex: turn.index, roundIndex: roundIdx, kind: 'round_started' });

      // 3. Send to controller.
      await updateModeratorOutput(topicId, turn.index, roundIdx, { status: 'running', raw: '' });
      await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });

      const before = await sendToContentScript(controller.tabId, { type: 'read_latest' });
      const countBefore = before?.count ?? 0;

      const sendRes = await sendToContentScript(controller.tabId, {
        type: 'send_prompt',
        text: nextControllerInput,
      });
      if (!sendRes?.ok) throw new Error('controller send failed: ' + (sendRes?.error || 'unknown'));

      const controllerRaw = await pollUntilDone(
        controller.tabId,
        async (t, done) => {
          await updateModeratorOutput(topicId, turn.index, roundIdx, {
            status: done ? 'done' : 'running',
            raw: t,
          });
          await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });
        },
        stepTimeout,
        () => isCancelRequested(topicId),
        countBefore + 1
      );

      // 4. Parse commands.
      const parsed = parseAgenticOutput(controllerRaw);
      await updateModeratorOutput(topicId, turn.index, roundIdx, {
        status: 'done',
        raw: controllerRaw,
        followups: Object.fromEntries(parsed.asks.map((a) => [a.alias, a.prompt])),
        finalText: parsed.finalText,
        decision: parsed.finalText ? 'DONE' : 'CONTINUE',
      });
      await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });

      // 5. If DONE, finish.
      if (parsed.finalText) {
        await finishRound(topicId, turn.index, roundIdx);
        await finishTurn(topicId, turn.index, parsed.finalText);
        await setTopicStatus(topicId, 'done');
        await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
        return;
      }

      // 6. No commands? Treat raw output as final to avoid infinite loop.
      if (parsed.asks.length === 0 && parsed.reads.length === 0) {
        await finishRound(topicId, turn.index, roundIdx);
        await finishTurn(topicId, turn.index, controllerRaw);
        await setTopicStatus(topicId, 'done');
        await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
        return;
      }

      // 7. Execute asks + reads in parallel.
      const workerByAlias = Object.fromEntries(workers.map((w) => [w.alias, w]));
      const askResults = await Promise.all(
        parsed.asks.map(async ({ alias, prompt }) => {
          const w = workerByAlias[alias];
          if (!w) return { kind: 'ask', alias, error: `unknown worker @${alias}` };
          try {
            await updateWorkerReply(topicId, turn.index, roundIdx, alias, { status: 'sending' });
            const beforeR = await sendToContentScript(w.tabId, { type: 'read_latest' });
            const cb = beforeR?.count ?? 0;
            const sr = await sendToContentScript(w.tabId, { type: 'send_prompt', text: prompt });
            if (!sr?.ok) throw new Error(sr?.error || 'send failed');
            await updateWorkerReply(topicId, turn.index, roundIdx, alias, { status: 'reading' });
            const text = await pollUntilDone(
              w.tabId,
              async (t, done) => {
                await updateWorkerReply(topicId, turn.index, roundIdx, alias, {
                  status: done ? 'done' : 'reading',
                  text: t,
                });
                await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });
              },
              stepTimeout,
              () => isCancelRequested(topicId),
              cb + 1
            );
            await updateWorkerReply(topicId, turn.index, roundIdx, alias, { status: 'done', text });
            return { kind: 'ask', alias, text };
          } catch (e) {
            await updateWorkerReply(topicId, turn.index, roundIdx, alias, {
              status: 'error',
              error: e?.message || String(e),
            });
            return { kind: 'ask', alias, error: e?.message || String(e) };
          }
        })
      );

      const readResults = await Promise.all(
        parsed.reads.map(async ({ alias }) => {
          const w = workerByAlias[alias];
          if (!w) return { kind: 'read', alias, error: `unknown worker @${alias}` };
          try {
            const r = await sendToContentScript(w.tabId, { type: 'read_latest' });
            if (!r?.ok) throw new Error(r?.error || 'read failed');
            return { kind: 'read', alias, text: r.text || '' };
          } catch (e) {
            return { kind: 'read', alias, error: e?.message || String(e) };
          }
        })
      );

      await finishRound(topicId, turn.index, roundIdx);

      // 8. Build tool result message for controller's next turn.
      nextControllerInput = formatToolResults([...askResults, ...readResults]);
    }

    // 9. Hit max turns without final — write whatever the last raw was.
    const final = (await getTopic(topicId)).turns[turn.index].rounds.slice(-1)[0]?.moderator_output?.raw
      || '(controller did not converge within turn limit)';
    await finishTurn(topicId, turn.index, final);
    await setTopicStatus(topicId, 'error', 'Reached max controller turns without <final>');
    await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
  } catch (e) {
    await setTopicStatus(topicId, 'error', e?.message || String(e));
    await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
    throw e;
  }
}

// ─── Broadcast orchestrator ─────────────────────────────────────────────
// Simplest possible mode: send the same prompt to every worker in parallel,
// poll each until done, no moderator, no follow-ups. Highest hit rate per spec.

async function runBroadcastTurn(topicId, prompt) {
  const settings = await getSettings();
  const stepTimeout = settings.stepTimeoutMs || 180_000;

  const topic = await getTopic(topicId);
  if (!topic) throw new Error('topic not found');
  if (topic.status === 'running') {
    console.warn('[CommandPanel] topic already running, skipping double-start', topicId);
    return;
  }

  // In broadcast mode, EVERY bound tab is a worker (no moderator role).
  const workers = Object.entries(topic.aiSessions).map(([alias, s]) => ({ alias, ...s }));
  if (workers.length === 0) throw new Error('No AI tabs available.');

  const turn = await appendTurn(topicId, prompt, workers.map((w) => w.alias));
  await setTopicStatus(topicId, 'running');
  await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_started' });

  try {
    await appendRound(topicId, turn.index, workers.map((w) => w.alias));
    await broadcastEvent({ topicId, turnIndex: turn.index, roundIndex: 0, kind: 'round_started' });

    await Promise.all(
      workers.map(async (w) => {
        await updateWorkerReply(topicId, turn.index, 0, w.alias, { status: 'sending' });
        await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });
        try {
          const before = await sendToContentScript(w.tabId, { type: 'read_latest' });
          const countBefore = before?.count ?? 0;

          const sendRes = await sendToContentScript(w.tabId, {
            type: 'send_prompt',
            text: prompt,
          });
          if (!sendRes?.ok) throw new Error(sendRes?.error || 'send failed');
          await updateWorkerReply(topicId, turn.index, 0, w.alias, { status: 'reading' });
          const text = await pollUntilDone(
            w.tabId,
            async (t, done) => {
              await updateWorkerReply(topicId, turn.index, 0, w.alias, {
                status: done ? 'done' : 'reading',
                text: t,
              });
              await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });
            },
            stepTimeout,
            () => isCancelRequested(topicId),
            countBefore + 1
          );
          await updateWorkerReply(topicId, turn.index, 0, w.alias, { status: 'done', text });
        } catch (e) {
          await updateWorkerReply(topicId, turn.index, 0, w.alias, {
            status: 'error',
            error: e?.message || String(e),
          });
        }
        await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });
      })
    );

    // Build final answer = concatenated worker replies.
    const turnNow = await getTopic(topicId);
    const round = turnNow.turns[turn.index].rounds[0];
    const parts = [];
    for (const [alias, r] of Object.entries(round.worker_replies)) {
      if (r.status === 'done' && r.text) {
        parts.push(`### @${alias}\n${r.text}`);
      } else if (r.status === 'error') {
        parts.push(`### @${alias}\n[error: ${r.error || 'unknown'}]`);
      }
    }
    const final = parts.join('\n\n') || '(no replies received)';

    await finishRound(topicId, turn.index, 0);
    await finishTurn(topicId, turn.index, final);
    await setTopicStatus(topicId, 'done');
    await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
  } catch (e) {
    await setTopicStatus(topicId, 'error', e?.message || String(e));
    await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
    throw e;
  }
}

// ─── Direct orchestrator ────────────────────────────────────────────────
// Send the user's raw prompt to ONE chosen tab (Controller dropdown), read
// its reply, done. No system prompt, no orchestration, no other tabs touched.
// Use case: testing AI-browser-native features like "@tab" references where
// the controller AI itself reads the other tabs via the browser's built-in
// cross-tab capability — extension just sends/reads one tab.

async function runDirectTurn(topicId, prompt) {
  const settings = await getSettings();
  const stepTimeout = settings.stepTimeoutMs || 180_000;
  const target = settings.moderatorTarget || '@auto';

  const topic = await getTopic(topicId);
  if (!topic) throw new Error('topic not found');
  if (topic.status === 'running') {
    console.warn('[CommandPanel] topic already running, skipping double-start', topicId);
    return;
  }

  // Resolve which tab to send to. Use the live registry (not topic.aiSessions)
  // so the user can open a fresh tab and immediately target it.
  const registry = await buildRegistry();
  if (registry.length === 0) throw new Error('No AI tabs detected.');
  let targetEntry = null;
  if (target === '@auto') {
    const plan = planRoles(registry, target);
    targetEntry = plan.moderator || plan.workers[0];
  } else {
    const alias = target.replace(/^@/, '');
    targetEntry = registry.find((e) => e.alias === alias);
  }
  if (!targetEntry) {
    throw new Error(`Controller tab "${target}" not found. Refresh and re-select.`);
  }

  const turn = await appendTurn(topicId, prompt, [targetEntry.alias]);
  await setTopicStatus(topicId, 'running');
  await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_started' });

  try {
    await appendRound(topicId, turn.index, [targetEntry.alias]);
    await broadcastEvent({ topicId, turnIndex: turn.index, roundIndex: 0, kind: 'round_started' });

    await updateWorkerReply(topicId, turn.index, 0, targetEntry.alias, { status: 'sending' });
    await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });

    const before = await sendToContentScript(targetEntry.tabId, { type: 'read_latest' });
    const countBefore = before?.count ?? 0;

    const sendRes = await sendToContentScript(targetEntry.tabId, {
      type: 'send_prompt',
      text: prompt,
    });
    if (!sendRes?.ok) throw new Error(sendRes?.error || 'send failed');

    await updateWorkerReply(topicId, turn.index, 0, targetEntry.alias, { status: 'reading' });

    const text = await pollUntilDone(
      targetEntry.tabId,
      async (t, done) => {
        await updateWorkerReply(topicId, turn.index, 0, targetEntry.alias, {
          status: done ? 'done' : 'reading',
          text: t,
        });
        await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'progress' });
      },
      stepTimeout,
      () => isCancelRequested(topicId),
      countBefore + 1
    );

    await updateWorkerReply(topicId, turn.index, 0, targetEntry.alias, { status: 'done', text });
    await finishRound(topicId, turn.index, 0);
    await finishTurn(topicId, turn.index, text);
    await setTopicStatus(topicId, 'done');
    await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
  } catch (e) {
    await setTopicStatus(topicId, 'error', e?.message || String(e));
    await broadcastEvent({ topicId, turnIndex: turn.index, kind: 'turn_done' });
    throw e;
  }
}

function buildWorkerFollowupPrompt({ originalQuestion, consensus, disagreement, followup }) {
  const lines = [];
  lines.push(`Discussion in progress on: "${originalQuestion}"`);
  lines.push('');
  if (consensus) {
    lines.push(`Current consensus among the panel:`);
    lines.push(consensus);
    lines.push('');
  }
  if (disagreement) {
    lines.push(`Key disagreements:`);
    lines.push(disagreement);
    lines.push('');
  }
  if (followup) {
    lines.push(`A follow-up question for you specifically:`);
    lines.push(followup);
  } else {
    lines.push(`Please refine your earlier position based on the above.`);
  }
  return lines.join('\n');
}

// ─── Message router ─────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === 'list_tabs') {
        sendResponse({ ok: true, tabs: await buildRegistry() });
        return;
      }

      // Debug: return EVERY tab Chrome reports, not just the AI ones we
      // recognize. Used to discover the actual URL of tabs like Comet's
      // new-tab page so we can decide whether to add it as a provider.
      if (msg?.type === 'list_all_tabs') {
        const tabs = await chrome.tabs.query({});
        const out = tabs.map((t) => ({
          tabId: t.id,
          windowId: t.windowId,
          url: t.url || '(empty)',
          title: t.title || '(no title)',
          active: t.active,
          status: t.status,
          provider: detectProvider(t.url)?.id || null,
        }));
        sendResponse({ ok: true, tabs: out });
        return;
      }

      if (msg?.type === 'plan_roles') {
        const reg = await buildRegistry();
        const settings = await getSettings();
        const plan = planRoles(reg, settings.moderatorTarget);
        sendResponse({ ok: true, registry: reg, plan });
        return;
      }

      if (msg?.type === 'send_to_tab') {
        const result = await sendToContentScript(msg.tabId, {
          type: 'send_prompt',
          text: String(msg.text ?? ''),
        });
        sendResponse(result);
        return;
      }

      if (msg?.type === 'read_tab') {
        const result = await sendToContentScript(msg.tabId, { type: 'read_latest' });
        sendResponse(result);
        return;
      }

      if (msg?.type === 'cancel_topic') {
        const { requestCancel } = await import('./storage.js');
        await requestCancel(msg.topicId);
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === 'run_deep_discussion') {
        // Fire-and-forget; the panel listens for topic_event broadcasts.
        // No matter what happens, finalize the topic so the panel never sits
        // forever waiting for a `turn_done` that never comes.
        const topicId = msg.topicId;
        runDeepDiscussionTurn(topicId, String(msg.prompt ?? ''))
          .catch(async (e) => {
            console.error('[CommandPanel] deep discussion failed:', e);
            try {
              await setTopicStatus(topicId, 'error', e?.message || String(e));
            } catch (_) {}
            try {
              await broadcastEvent({ topicId, kind: 'turn_done' });
            } catch (_) {}
          });
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === 'run_agentic') {
        const topicId = msg.topicId;
        runAgenticTurn(topicId, String(msg.prompt ?? ''))
          .catch(async (e) => {
            console.error('[CommandPanel] agentic failed:', e);
            try { await setTopicStatus(topicId, 'error', e?.message || String(e)); } catch (_) {}
            try { await broadcastEvent({ topicId, kind: 'turn_done' }); } catch (_) {}
          });
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === 'run_broadcast') {
        const topicId = msg.topicId;
        runBroadcastTurn(topicId, String(msg.prompt ?? ''))
          .catch(async (e) => {
            console.error('[CommandPanel] broadcast failed:', e);
            try { await setTopicStatus(topicId, 'error', e?.message || String(e)); } catch (_) {}
            try { await broadcastEvent({ topicId, kind: 'turn_done' }); } catch (_) {}
          });
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === 'run_direct') {
        const topicId = msg.topicId;
        runDirectTurn(topicId, String(msg.prompt ?? ''))
          .catch(async (e) => {
            console.error('[CommandPanel] direct failed:', e);
            try { await setTopicStatus(topicId, 'error', e?.message || String(e)); } catch (_) {}
            try { await broadcastEvent({ topicId, kind: 'turn_done' }); } catch (_) {}
          });
        sendResponse({ ok: true });
        return;
      }

      sendResponse({ ok: false, error: 'unknown message type' });
    } catch (e) {
      sendResponse({ ok: false, error: e?.message || String(e) });
    }
  })();
  return true;
});
