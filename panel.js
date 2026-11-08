// Command Panel — side panel.
// View layer: renders topics from storage, dispatches send to background SW,
// listens for topic_event broadcasts to re-render during a running discussion.

import {
  listTopics,
  getTopic,
  getActiveTopicId,
  setActiveTopicId,
  createTopic,
  deleteTopic,
  clearAllTopics,
  exportTopicToMarkdown,
  getSettings,
  updateSettings,
} from './storage.js';

const refreshBtn = document.getElementById('refresh');
const resetAllBtn = document.getElementById('reset-all');
const listAllTabsBtn = document.getElementById('list-all-tabs');
const topicSelect = document.getElementById('topic-select');
const newTopicBtn = document.getElementById('new-topic');
const deleteTopicBtn = document.getElementById('delete-topic');
const tabListEl = document.getElementById('tab-list');
const modeSelect = document.getElementById('mode-select');
const moderatorSelect = document.getElementById('moderator-select');
const rolesInfoEl = document.getElementById('roles-info');
const topicViewEl = document.getElementById('topic-view');
const promptEl = document.getElementById('prompt');
const sendBtn = document.getElementById('send');
const statusEl = document.getElementById('status');
const copyErrorBtn = document.getElementById('copy-error');

// Rolling log of error / status messages so the user can grab the last few
// when something fails — especially useful for Comet/Dia-style errors that
// flash briefly in the status line.
const errorLog = [];
const ERROR_LOG_MAX = 30;
function logEvent(level, msg) {
  errorLog.push(`[${new Date().toISOString()}] [${level}] ${msg}`);
  if (errorLog.length > ERROR_LOG_MAX) errorLog.shift();
}

let registry = [];
let rolePlan = { workers: [], moderator: null };
let activeTopicId = null;

function setStatus(msg, type = '') {
  statusEl.textContent = msg;
  statusEl.className = type;
  if (msg) logEvent(type || 'info', msg);
}

// ─── Tab discovery ─────────────────────────────────────────────────────

async function refreshRegistry() {
  const res = await chrome.runtime.sendMessage({ type: 'plan_roles' });
  if (!res?.ok) {
    registry = [];
    rolePlan = { workers: [], moderator: null };
  } else {
    registry = res.registry;
    rolePlan = res.plan;
  }
  await renderRegistry();
}

async function renderRegistry() {
  tabListEl.innerHTML = '';
  if (registry.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No AI tabs detected. Open chatgpt.com / claude.ai / gemini.google.com.';
    tabListEl.appendChild(li);
    rolesInfoEl.textContent = '';
    await renderModeratorSelect();
    return;
  }
  const moderatorAlias = rolePlan.moderator?.alias;
  for (const entry of registry) {
    const isMod = entry.alias === moderatorAlias;
    const li = document.createElement('li');
    const alias = document.createElement('span');
    alias.className = 'alias ' + (isMod ? 'moderator' : 'worker');
    alias.textContent = '@' + entry.alias;
    const tag = document.createElement('span');
    tag.className = 'role-tag ' + (isMod ? 'moderator' : 'worker');
    tag.textContent = isMod ? 'Moderator' : 'Worker';
    const title = document.createElement('span');
    title.className = 'tab-title';
    title.textContent = entry.title || entry.label;
    title.title = entry.url;
    li.appendChild(alias);
    li.appendChild(tag);
    li.appendChild(title);
    tabListEl.appendChild(li);
  }
  if (registry.length === 1) {
    rolesInfoEl.textContent = 'Only 1 AI tab detected — Moderator disabled. Open another AI tab to enable multi-round discussion.';
  } else {
    const wn = rolePlan.workers.length;
    rolesInfoEl.textContent = `${wn} worker${wn > 1 ? 's' : ''} + 1 moderator. Tip: open a fresh AI tab and pick it as Moderator to keep its context clean.`;
  }
  await renderModeratorSelect();
}

async function renderModeratorSelect() {
  const settings = await getSettings();
  const current = settings.moderatorTarget || '@auto';
  moderatorSelect.innerHTML = '';

  const opts = [
    { value: '@auto', label: 'Auto (prefer Claude)' },
    ...registry.map((e) => ({ value: '@' + e.alias, label: '@' + e.alias + ' — ' + (e.title || e.label) })),
  ];
  for (const o of opts) {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    if (o.value === current) opt.selected = true;
    moderatorSelect.appendChild(opt);
  }

  // If the saved setting points at an alias that no longer exists, fall back
  // to @auto in the UI (we keep the storage value so reopening the tab restores it).
  const validValues = new Set(opts.map((o) => o.value));
  if (!validValues.has(current)) {
    moderatorSelect.value = '@auto';
  }
}

moderatorSelect.addEventListener('change', async () => {
  await updateSettings({ moderatorTarget: moderatorSelect.value });
  await refreshRegistry();
});

async function renderModeSelect() {
  const settings = await getSettings();
  const current = settings.defaultMode || 'agentic';
  modeSelect.value = current;
}

modeSelect.addEventListener('change', async () => {
  await updateSettings({ defaultMode: modeSelect.value });
});

// ─── Topic list ────────────────────────────────────────────────────────

async function refreshTopicList() {
  const topics = await listTopics();
  activeTopicId = await getActiveTopicId();
  topicSelect.innerHTML = '';
  if (topics.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '(no topics yet — create one)';
    topicSelect.appendChild(opt);
    activeTopicId = null;
  } else {
    for (const t of topics) {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.title;
      if (t.id === activeTopicId) opt.selected = true;
      topicSelect.appendChild(opt);
    }
    if (!activeTopicId || !topics.find((t) => t.id === activeTopicId)) {
      activeTopicId = topics[0].id;
      await setActiveTopicId(activeTopicId);
      topicSelect.value = activeTopicId;
    }
  }
  await renderActiveTopic();
}

topicSelect.addEventListener('change', async () => {
  if (!topicSelect.value) return;
  activeTopicId = topicSelect.value;
  await setActiveTopicId(activeTopicId);
  await syncFromStorage();
});

newTopicBtn.addEventListener('click', async () => {
  await createTopicFromCurrentRegistry();
  // Force Send back to enabled — old topic may have been stuck.
  sendBtn.disabled = false;
  setStatus('');
});

deleteTopicBtn.addEventListener('click', async () => {
  if (!activeTopicId) return;
  if (!confirm('Delete this topic?')) return;
  await deleteTopic(activeTopicId);
  await refreshTopicList();
});

async function createTopicFromCurrentRegistry() {
  await refreshRegistry();
  if (registry.length === 0) {
    setStatus('No AI tabs detected.', 'error');
    return null;
  }
  const settings = await getSettings();
  const mode = settings.defaultMode || 'agentic';

  const aiSessions = {};
  const moderatorAlias = rolePlan.moderator?.alias;
  for (const e of registry) {
    // Broadcast mode has no moderator role — every tab is a worker.
    const role =
      mode === 'broadcast'
        ? 'worker'
        : e.alias === moderatorAlias
          ? 'moderator'
          : 'worker';
    aiSessions[e.alias] = {
      provider: e.provider,
      tabId: e.tabId,
      conversationUrl: e.url,
      role,
    };
  }
  const topic = await createTopic({ aiSessions, mode });
  await refreshTopicList();
  return topic;
}

// ─── Render active topic ───────────────────────────────────────────────

async function renderActiveTopic() {
  topicViewEl.innerHTML = '';
  if (!activeTopicId) {
    const empty = document.createElement('div');
    empty.className = 'no-topic';
    empty.textContent = 'No active topic. Click "+ New Topic" or just type a prompt and press Send.';
    topicViewEl.appendChild(empty);
    return;
  }
  const topic = await getTopic(activeTopicId);
  if (!topic) {
    activeTopicId = null;
    return;
  }

  // Header
  const head = document.createElement('div');
  head.className = 'topic-header';
  const title = document.createElement('div');
  title.className = 'topic-title';
  title.textContent = topic.title;
  title.title = topic.title;
  head.appendChild(title);
  const status = document.createElement('span');
  status.className = `topic-status topic-status-${topic.status}`;
  status.textContent = topic.status;
  head.appendChild(status);
  if (topic.status === 'running') {
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'topic-export';
    cancelBtn.textContent = 'Force stop';
    cancelBtn.title = 'Immediately mark this topic cancelled and unlock Send.';
    cancelBtn.addEventListener('click', async () => {
      cancelBtn.disabled = true;
      cancelBtn.textContent = 'Stopping…';
      // 1) Tell the SW to abort cooperatively (works if SW is alive).
      chrome.runtime.sendMessage({ type: 'cancel_topic', topicId: topic.id }).catch(() => {});
      // 2) Force the storage state ourselves so the panel recovers even if
      //    the SW is hung or dead.
      const { setTopicStatus } = await import('./storage.js');
      await setTopicStatus(topic.id, 'cancelled', 'User force-stopped');
      sendBtn.disabled = false;
      setStatus('Topic stopped.', 'success');
      await syncFromStorage();
    });
    head.appendChild(cancelBtn);
  }
  const exportBtn = document.createElement('button');
  exportBtn.className = 'topic-export';
  exportBtn.textContent = 'Export';
  exportBtn.addEventListener('click', async () => {
    const md = exportTopicToMarkdown(topic);
    await navigator.clipboard.writeText(md);
    setStatus('Markdown copied.', 'success');
    setTimeout(() => setStatus(''), 2000);
  });
  head.appendChild(exportBtn);
  topicViewEl.appendChild(head);

  // Turns
  for (const turn of topic.turns) {
    topicViewEl.appendChild(makeTurnCard(turn));
  }

  topicViewEl.scrollTop = topicViewEl.scrollHeight;
}

function makeTurnCard(turn) {
  const card = document.createElement('article');
  card.className = 'turn-card';

  const head = document.createElement('div');
  head.className = 'turn-head';
  head.textContent = `Turn ${turn.index + 1}`;
  card.appendChild(head);

  const prompt = document.createElement('div');
  prompt.className = 'turn-prompt';
  prompt.textContent = turn.prompt;
  card.appendChild(prompt);

  for (const round of turn.rounds) {
    card.appendChild(makeRoundBlock(round));
  }

  if (turn.finalAnswer) {
    const fin = document.createElement('div');
    fin.className = 'final-answer';
    const lbl = document.createElement('div');
    lbl.className = 'label';
    lbl.textContent = 'Final answer';
    fin.appendChild(lbl);
    const txt = document.createElement('div');
    txt.textContent = turn.finalAnswer;
    fin.appendChild(txt);
    card.appendChild(fin);
  }
  return card;
}

function makeRoundBlock(round) {
  const block = document.createElement('div');
  block.className = 'round-block';

  const label = document.createElement('div');
  label.className = 'round-label';
  label.textContent = `Round ${round.index + 1}`;
  block.appendChild(label);

  for (const [alias, reply] of Object.entries(round.worker_replies)) {
    block.appendChild(makeReplyBlock(alias, reply));
  }

  const m = round.moderator_output;
  if (m && m.status !== 'idle') {
    block.appendChild(makeModeratorBlock(m));
  }

  return block;
}

function fmtElapsed(ts) {
  if (!ts) return '';
  const ms = Date.now() - ts;
  if (ms < 1500) return '';
  if (ms < 60000) return `${Math.floor(ms / 1000)}s`;
  return `${Math.floor(ms / 60000)}m${Math.floor((ms % 60000) / 1000)}s`;
}

function makeReplyBlock(alias, reply) {
  const wrap = document.createElement('div');
  wrap.className = 'reply-block';

  const head = document.createElement('div');
  head.className = 'reply-head';
  const aliasEl = document.createElement('span');
  aliasEl.className = 'reply-alias';
  aliasEl.textContent = '@' + alias;
  head.appendChild(aliasEl);
  const stEl = document.createElement('span');
  stEl.className = `reply-status reply-status-${reply.status}`;
  stEl.textContent = reply.status;
  head.appendChild(stEl);

  // Show elapsed time for non-terminal statuses so the user can tell whether
  // a slow step is progressing or hung.
  const isLive = reply.status !== 'done' && reply.status !== 'error';
  if (isLive) {
    const elapsed = fmtElapsed(reply.lastUpdatedAt);
    if (elapsed) {
      const elapsedEl = document.createElement('span');
      elapsedEl.className = 'elapsed';
      elapsedEl.textContent = elapsed;
      head.appendChild(elapsedEl);
    }
  }
  wrap.appendChild(head);

  const body = document.createElement('div');
  body.className = 'reply-body';
  if (reply.error) {
    body.classList.add('error');
    body.textContent = reply.error;
  } else if (reply.text) {
    body.textContent = reply.text;
  } else {
    body.classList.add('empty');
    body.textContent = '…';
  }
  wrap.appendChild(body);
  return wrap;
}

function makeModeratorBlock(m) {
  const wrap = document.createElement('div');
  wrap.className = 'moderator-block';

  const head = document.createElement('div');
  head.className = 'reply-head';
  const aliasEl = document.createElement('span');
  aliasEl.className = 'reply-alias';
  aliasEl.textContent = 'Moderator';
  head.appendChild(aliasEl);
  const stEl = document.createElement('span');
  stEl.className = `reply-status reply-status-${m.status}`;
  stEl.textContent = m.status;
  head.appendChild(stEl);
  if (m.decision) {
    const dec = document.createElement('span');
    dec.className = 'moderator-decision';
    dec.textContent = m.decision;
    head.appendChild(dec);
  }
  const isLive = m.status !== 'done' && m.status !== 'error' && m.status !== 'idle';
  if (isLive) {
    const elapsed = fmtElapsed(m.lastUpdatedAt);
    if (elapsed) {
      const elapsedEl = document.createElement('span');
      elapsedEl.className = 'elapsed';
      elapsedEl.textContent = elapsed;
      head.appendChild(elapsedEl);
    }
  }
  wrap.appendChild(head);

  if (m.error) {
    const err = document.createElement('div');
    err.className = 'reply-body error';
    err.textContent = m.error;
    wrap.appendChild(err);
    return wrap;
  }

  if (m.consensus) {
    wrap.appendChild(makeKv('Consensus', m.consensus));
  }
  if (m.disagreement) {
    wrap.appendChild(makeKv('Disagreement', m.disagreement));
  }
  const fEntries = Object.entries(m.followups || {});
  if (fEntries.length > 0) {
    const fHeader = document.createElement('div');
    fHeader.className = 'moderator-row';
    const k = document.createElement('span');
    k.className = 'key';
    k.textContent = 'Follow-ups';
    fHeader.appendChild(k);
    wrap.appendChild(fHeader);
    for (const [a, txt] of fEntries) {
      const row = document.createElement('div');
      row.className = 'moderator-followup';
      const al = document.createElement('span');
      al.className = 'alias';
      al.textContent = '@' + a + ': ';
      row.appendChild(al);
      row.appendChild(document.createTextNode(txt));
      wrap.appendChild(row);
    }
  }
  if (m.finalText) {
    wrap.appendChild(makeKv('Final', m.finalText));
  }
  // If there's no parsed content but there's raw, show raw.
  if (!m.consensus && !m.disagreement && !m.finalText && m.raw) {
    wrap.appendChild(makeKv('Raw', m.raw.slice(0, 800) + (m.raw.length > 800 ? '…' : '')));
  }

  return wrap;
}

function makeKv(key, val) {
  const row = document.createElement('div');
  row.className = 'moderator-row';
  const k = document.createElement('span');
  k.className = 'key';
  k.textContent = key + ': ';
  const v = document.createElement('span');
  v.className = 'val';
  v.textContent = val;
  row.appendChild(k);
  row.appendChild(v);
  return row;
}

// ─── Dispatch ──────────────────────────────────────────────────────────

async function dispatch() {
  const text = promptEl.value.trim();
  if (!text) return;

  await refreshRegistry();
  if (registry.length === 0) {
    setStatus('No AI tabs detected.', 'error');
    return;
  }

  // If no active topic, auto-create one bound to current registry.
  let topic = activeTopicId ? await getTopic(activeTopicId) : null;
  if (!topic) {
    topic = await createTopicFromCurrentRegistry();
    if (!topic) return;
  }

  const mode = topic.mode || 'agentic';
  const messageType =
    mode === 'direct'
      ? 'run_direct'
      : mode === 'agentic'
        ? 'run_agentic'
        : mode === 'broadcast'
          ? 'run_broadcast'
          : 'run_deep_discussion';

  sendBtn.disabled = true;
  const modeLabel =
    mode === 'direct'
      ? `Direct (sending to @${rolePlan.moderator?.alias || '?'})`
      : mode === 'agentic'
        ? `Agentic (controller @${rolePlan.moderator?.alias || '?'} orchestrating ${rolePlan.workers.length} worker${rolePlan.workers.length > 1 ? 's' : ''})`
        : mode === 'broadcast'
          ? `Broadcast (${registry.length} tab${registry.length > 1 ? 's' : ''} in parallel)`
          : `Deep discussion (${rolePlan.workers.length} worker${rolePlan.workers.length > 1 ? 's' : ''}${rolePlan.moderator ? ' + moderator' : ''})`;
  setStatus(`Running ${modeLabel}…`);
  promptEl.value = '';

  const res = await chrome.runtime.sendMessage({
    type: messageType,
    topicId: topic.id,
    prompt: text,
  });

  if (!res?.ok) {
    setStatus('Failed to start: ' + (res?.error || 'unknown'), 'error');
    sendBtn.disabled = false;
    return;
  }

  // The SW broadcasts topic_event as it progresses; our listener will re-render.
  await renderActiveTopic();
}

// ─── Wire-up + event listening ─────────────────────────────────────────

sendBtn.addEventListener('click', dispatch);
refreshBtn.addEventListener('click', async () => {
  await refreshRegistry();
});

// Copy the recent error/status log + the active topic's lastError + any
// per-reply errors, so the user can paste a full report.
copyErrorBtn.addEventListener('click', async () => {
  const lines = [];
  lines.push(`Command Panel error report — ${new Date().toISOString()}`);
  lines.push('');

  if (activeTopicId) {
    const t = await getTopic(activeTopicId);
    if (t) {
      lines.push(`Active topic: ${t.title} (${t.id})`);
      lines.push(`Status: ${t.status}`);
      if (t.lastError) lines.push(`Topic.lastError: ${t.lastError}`);
      // Pull worker / moderator errors from the most recent turn.
      const lastTurn = t.turns[t.turns.length - 1];
      if (lastTurn) {
        lines.push(`Last turn prompt: ${lastTurn.prompt}`);
        const lastRound = lastTurn.rounds[lastTurn.rounds.length - 1];
        if (lastRound) {
          for (const [alias, r] of Object.entries(lastRound.worker_replies || {})) {
            if (r.error) lines.push(`@${alias} reply error: ${r.error}`);
          }
          if (lastRound.moderator_output?.error) {
            lines.push(`Moderator/controller error: ${lastRound.moderator_output.error}`);
          }
        }
      }
      lines.push('');
    }
  }

  lines.push('--- Recent UI events ---');
  for (const e of errorLog) lines.push(e);

  const report = lines.join('\n');
  try {
    await navigator.clipboard.writeText(report);
    setStatus('Error report copied.', 'success');
    setTimeout(() => setStatus(''), 2000);
  } catch (e) {
    setStatus('Clipboard write failed: ' + (e?.message || String(e)), 'error');
  }
});

resetAllBtn.addEventListener('click', async () => {
  if (!confirm('Delete ALL topics and history? This cannot be undone.')) return;
  await clearAllTopics();
  sendBtn.disabled = false;
  setStatus('All history deleted.', 'success');
  await refreshTopicList();
  setTimeout(() => setStatus(''), 2000);
});

// Show every tab Chrome reports — used to discover the URL of unrecognized
// tabs (e.g. Comet's new-tab page) so we know whether we can drive them.
listAllTabsBtn.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'list_all_tabs' });
  if (!res?.ok) {
    setStatus('Failed to list tabs: ' + (res?.error || 'unknown'), 'error');
    return;
  }
  renderAllTabsDialog(res.tabs);
});

function renderAllTabsDialog(tabs) {
  const existing = document.getElementById('all-tabs-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'all-tabs-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.4);z-index:9999;display:flex;align-items:center;justify-content:center;padding:20px;';

  const box = document.createElement('div');
  box.style.cssText = 'background:#fff;border-radius:6px;max-width:100%;max-height:100%;overflow:auto;padding:14px;font-size:11px;line-height:1.4;';

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:8px;';
  const title = document.createElement('strong');
  title.textContent = `All open tabs (${tabs.length})`;
  const closeBtn = document.createElement('button');
  closeBtn.textContent = 'Close';
  closeBtn.addEventListener('click', () => overlay.remove());
  head.appendChild(title);
  head.appendChild(closeBtn);
  box.appendChild(head);

  const hint = document.createElement('div');
  hint.style.cssText = 'color:#888;margin-bottom:8px;';
  hint.textContent = 'Look here for the URL of tabs the extension does not recognize (e.g. Comet new-tab page). If a tab has provider=null, we cannot send/read it without adding a new provider.';
  box.appendChild(hint);

  const list = document.createElement('div');
  list.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
  for (const t of tabs) {
    const row = document.createElement('div');
    row.style.cssText = 'border:1px solid #eee;border-radius:4px;padding:6px 8px;font-family:ui-monospace,Menlo,monospace;';
    const tag = t.provider
      ? `<span style="background:#e6f4ef;color:#10a37f;padding:1px 5px;border-radius:3px;font-size:9px;">@${t.provider}</span>`
      : `<span style="background:#fdecea;color:#c0392b;padding:1px 5px;border-radius:3px;font-size:9px;">unrecognized</span>`;
    row.innerHTML = `
      <div style="display:flex;gap:6px;align-items:center;margin-bottom:2px;">
        <strong>#${t.tabId}</strong> ${tag}
        <span style="color:#666;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(t.title)}</span>
      </div>
      <div style="color:#10a37f;word-break:break-all;">${escapeHtml(t.url)}</div>
    `;
    list.appendChild(row);
  }
  box.appendChild(list);
  overlay.appendChild(box);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove();
  });
  document.body.appendChild(overlay);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}


promptEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    dispatch();
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'registry_changed') {
    refreshRegistry();
    return;
  }
  if (msg?.type === 'topic_event') {
    if (msg.topicId !== activeTopicId) return;
    scheduleRender();
    return;
  }
});

let renderTimer = null;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(async () => {
    renderTimer = null;
    await syncFromStorage();
  }, 300);
}

// Read the active topic from storage, re-render, and unlock Send if the
// topic is no longer running. This is the canonical "catch up" function:
// called on topic_event broadcasts AND on a slow fallback poll, so the panel
// never gets permanently stuck even if a broadcast is missed (panel was
// unfocused, SW was killed, etc.).
async function syncFromStorage() {
  await renderActiveTopic();
  if (!activeTopicId) {
    sendBtn.disabled = false;
    return;
  }
  const t = await getTopic(activeTopicId);
  if (!t || t.status !== 'running') {
    sendBtn.disabled = false;
    if (t?.status === 'done') setStatus('');
    else if (t?.status === 'error') {
      setStatus(t.lastError ? `Error: ${t.lastError}` : 'Topic ended with error.', 'error');
    }
  }
}

// Fallback poll: while Send is disabled (= we believe a discussion is
// running), re-check storage every 2s. If broadcasts were missed, this
// recovers. When Send is enabled, no polling cost.
setInterval(async () => {
  if (!sendBtn.disabled) return;
  await syncFromStorage();
}, 2000);

document.addEventListener('visibilitychange', async () => {
  if (!document.hidden) {
    await refreshRegistry();
    await refreshTopicList();
    await syncFromStorage();
  }
});

// On panel load: auto-reset any topic stuck in "running" with no update for >2min.
// SW may have died, or the user reloaded the extension while a flow was running —
// either way, the topic is dead and we should mark it so Send can be used again.
async function reapStuckTopics() {
  const { setTopicStatus } = await import('./storage.js');
  const topics = await listTopics();
  const now = Date.now();
  const STALE_MS = 2 * 60 * 1000;
  for (const t of topics) {
    if (t.status === 'running' && now - t.updatedAt > STALE_MS) {
      await setTopicStatus(
        t.id,
        'error',
        'Topic appeared stuck (no updates for 2+ min). Auto-reset on panel load.'
      );
    }
  }
}

// Long-lived port to the service worker. As long as this is connected, the
// SW will not be unloaded by Chrome — important during multi-round flows
// that span 30+ seconds of polling.
let __keepalivePort = null;
function ensureKeepalivePort() {
  if (__keepalivePort) return;
  try {
    __keepalivePort = chrome.runtime.connect({ name: 'command-panel' });
    __keepalivePort.onDisconnect.addListener(() => {
      __keepalivePort = null;
      // Reconnect on next tick — SW may have died and respawned.
      setTimeout(ensureKeepalivePort, 250);
    });
  } catch (_) {
    setTimeout(ensureKeepalivePort, 1000);
  }
}
ensureKeepalivePort();

// Initial.
(async () => {
  await reapStuckTopics();
  await renderModeSelect();
  await refreshRegistry();
  await refreshTopicList();
})();
