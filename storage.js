// Command Panel — storage layer (v0.3, topic-based).
//
// Topic = a long-lived discussion thread (like one chat in ChatGPT's sidebar).
// Turn  = one user prompt + the multi-round agentic discussion that resolves it.
// Round = within a turn, one cycle of (workers respond) -> (moderator reacts).
//
// Concurrency: many round operations run in parallel (each worker updates its
// own slot). All mutating helpers serialize through __writeLock to avoid
// read-modify-write clobbering.

const STORAGE_KEY = 'commandPanel.v3';
const MAX_TOPICS = 200;

const DEFAULT_STATE = {
  topics: {},
  activeTopicId: null,
  settings: {
    moderatorTarget: '@auto',
    maxRoundsPerTurn: 3,
    stepTimeoutMs: 180000,
    defaultMode: 'agentic', // 'agentic' | 'broadcast' | 'deep_discussion'
    maxAgenticTurns: 8,
  },
};

async function readAll() {
  const obj = await chrome.storage.local.get(STORAGE_KEY);
  return obj[STORAGE_KEY] || structuredClone(DEFAULT_STATE);
}

async function writeAll(state) {
  await chrome.storage.local.set({ [STORAGE_KEY]: state });
}

let __writeLock = Promise.resolve();
function withLock(fn) {
  const next = __writeLock.then(() => fn());
  __writeLock = next.catch(() => {});
  return next;
}

// modify(mutator): atomic read-modify-write. The mutator function receives
// the live state object, mutates it in place, and optionally returns a value
// (e.g. a freshly-created entity).
function modify(mutator) {
  return withLock(async () => {
    const state = await readAll();
    const result = await mutator(state);
    await writeAll(state);
    return result;
  });
}

// ─── Settings ───────────────────────────────────────────────────────────

export async function getSettings() {
  return (await readAll()).settings;
}

export async function updateSettings(patch) {
  return modify((state) => {
    state.settings = { ...state.settings, ...patch };
    return state.settings;
  });
}

// ─── Topics ─────────────────────────────────────────────────────────────

export async function listTopics() {
  const state = await readAll();
  return Object.values(state.topics).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getTopic(topicId) {
  return (await readAll()).topics[topicId] || null;
}

export async function getActiveTopicId() {
  return (await readAll()).activeTopicId;
}

export async function setActiveTopicId(topicId) {
  return modify((state) => {
    state.activeTopicId = topicId;
  });
}

export async function createTopic({ aiSessions, mode }) {
  return modify((state) => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();
    state.topics[id] = {
      id,
      title: 'Untitled topic',
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      mode: mode || state.settings.defaultMode || 'agentic',
      aiSessions: aiSessions || {},
      turns: [],
    };
    state.activeTopicId = id;
    pruneIfNeeded(state);
    return state.topics[id];
  });
}

export async function renameTopic(topicId, title) {
  return modify((state) => {
    const t = state.topics[topicId];
    if (!t) return;
    t.title = title;
    t.updatedAt = Date.now();
  });
}

export async function setTopicStatus(topicId, status, error = null) {
  return modify((state) => {
    const t = state.topics[topicId];
    if (!t) return;
    t.status = status;
    if (error) t.lastError = error;
    t.updatedAt = Date.now();
  });
}

// Soft cancel: marks the topic so the orchestrator can bail out at its next
// safe checkpoint. The current AI tab roundtrip may still complete.
export async function requestCancel(topicId) {
  return modify((state) => {
    const t = state.topics[topicId];
    if (!t) return;
    t.cancelRequested = true;
    t.updatedAt = Date.now();
  });
}

export async function isCancelRequested(topicId) {
  const state = await readAll();
  return !!state.topics[topicId]?.cancelRequested;
}

export async function deleteTopic(topicId) {
  return modify((state) => {
    delete state.topics[topicId];
    if (state.activeTopicId === topicId) state.activeTopicId = null;
  });
}

export async function clearAllTopics() {
  return modify((state) => {
    state.topics = {};
    state.activeTopicId = null;
  });
}

// ─── Turns + rounds ─────────────────────────────────────────────────────

export async function appendTurn(topicId, prompt, _workerAliases) {
  return modify((state) => {
    const t = state.topics[topicId];
    if (!t) throw new Error(`topic ${topicId} not found`);
    const turn = {
      index: t.turns.length,
      createdAt: Date.now(),
      finishedAt: null,
      prompt,
      rounds: [],
      finalAnswer: null,
    };
    t.turns.push(turn);
    if (t.title === 'Untitled topic' && t.turns.length === 1) {
      t.title = prompt.slice(0, 60).trim() + (prompt.length > 60 ? '…' : '');
    }
    t.updatedAt = Date.now();
    return turn;
  });
}

export async function appendRound(topicId, turnIndex, workerAliases) {
  return modify((state) => {
    const turn = state.topics[topicId]?.turns?.[turnIndex];
    if (!turn) throw new Error('turn not found');
    const replies = {};
    for (const a of workerAliases) {
      replies[a] = { status: 'pending', text: '', error: null, lastUpdatedAt: Date.now() };
    }
    const round = {
      index: turn.rounds.length,
      startedAt: Date.now(),
      finishedAt: null,
      worker_replies: replies,
      moderator_output: {
        status: 'idle',
        raw: '',
        consensus: '',
        disagreement: '',
        followups: {},
        finalText: null,
        decision: null,
        error: null,
        lastUpdatedAt: Date.now(),
      },
    };
    turn.rounds.push(round);
    state.topics[topicId].updatedAt = Date.now();
    return round;
  });
}

export async function updateWorkerReply(topicId, turnIndex, roundIndex, alias, patch) {
  return modify((state) => {
    const r = state.topics[topicId]?.turns?.[turnIndex]?.rounds?.[roundIndex];
    if (!r) return;
    const reply = r.worker_replies[alias];
    if (!reply) return;
    Object.assign(reply, patch, { lastUpdatedAt: Date.now() });
    state.topics[topicId].updatedAt = Date.now();
  });
}

export async function updateModeratorOutput(topicId, turnIndex, roundIndex, patch) {
  return modify((state) => {
    const r = state.topics[topicId]?.turns?.[turnIndex]?.rounds?.[roundIndex];
    if (!r) return;
    Object.assign(r.moderator_output, patch, { lastUpdatedAt: Date.now() });
    state.topics[topicId].updatedAt = Date.now();
  });
}

export async function finishRound(topicId, turnIndex, roundIndex) {
  return modify((state) => {
    const r = state.topics[topicId]?.turns?.[turnIndex]?.rounds?.[roundIndex];
    if (!r) return;
    r.finishedAt = Date.now();
    state.topics[topicId].updatedAt = Date.now();
  });
}

export async function finishTurn(topicId, turnIndex, finalAnswer) {
  return modify((state) => {
    const turn = state.topics[topicId]?.turns?.[turnIndex];
    if (!turn) return;
    turn.finishedAt = Date.now();
    turn.finalAnswer = finalAnswer;
    state.topics[topicId].updatedAt = Date.now();
  });
}

// ─── Pruning + export ───────────────────────────────────────────────────

function pruneIfNeeded(state) {
  const list = Object.values(state.topics);
  if (list.length <= MAX_TOPICS) return;
  list.sort((a, b) => a.updatedAt - b.updatedAt);
  const drop = list.length - MAX_TOPICS;
  for (let i = 0; i < drop; i++) delete state.topics[list[i].id];
}

export function exportTopicToMarkdown(topic) {
  const out = [];
  out.push(`# ${topic.title}`);
  out.push(`*${new Date(topic.createdAt).toISOString()}*`);
  out.push('');
  out.push(`**AI sessions:**`);
  for (const [alias, s] of Object.entries(topic.aiSessions)) {
    out.push(`- @${alias} (${s.provider}) — ${s.role}`);
  }
  out.push('');
  for (const turn of topic.turns) {
    out.push(`## Turn ${turn.index + 1}`);
    out.push('');
    out.push(`**Q:** ${turn.prompt}`);
    out.push('');
    for (const round of turn.rounds) {
      out.push(`### Round ${round.index + 1}`);
      out.push('');
      for (const [alias, reply] of Object.entries(round.worker_replies)) {
        out.push(`**@${alias}** *(${reply.status})*`);
        if (reply.error) out.push(`> Error: ${reply.error}`);
        else out.push(reply.text || '*(empty)*');
        out.push('');
      }
      const m = round.moderator_output;
      if (m.status !== 'idle') {
        out.push(`**Moderator** *(${m.status}, decision: ${m.decision || '–'})*`);
        if (m.error) out.push(`> Error: ${m.error}`);
        else {
          if (m.consensus) out.push(`*Consensus:* ${m.consensus}`);
          if (m.disagreement) out.push(`*Disagreement:* ${m.disagreement}`);
          if (Object.keys(m.followups).length) {
            out.push('*Follow-ups:*');
            for (const [a, f] of Object.entries(m.followups)) out.push(`- @${a}: ${f}`);
          }
          if (m.finalText) {
            out.push('');
            out.push('*Final:*');
            out.push(m.finalText);
          }
        }
        out.push('');
      }
    }
    if (turn.finalAnswer) {
      out.push(`### Final answer`);
      out.push('');
      out.push(turn.finalAnswer);
      out.push('');
    }
  }
  return out.join('\n');
}
