// Command Panel — content script for claude.ai.
//
// DOM notes (claude.ai web UI, verified 2025-2026):
//   - Input editor: a ProseMirror contenteditable div, usually
//     `div.ProseMirror[contenteditable="true"]`.
//   - Send button: a <button> with aria-label containing "Send"
//     (Anthropic has flipped between "Send Message" and "Send message").
//   - Stop button: aria-label containing "Stop".
//   - Assistant messages: container divs class `font-claude-message`
//     (or any class starting with `font-claude`); the streaming one carries
//     a `data-is-streaming` attribute.

(() => {
  if (window.__commandPanelClaudeLoaded__) return;
  window.__commandPanelClaudeLoaded__ = true;

  const SELECTORS = {
    input: 'div.ProseMirror[contenteditable="true"]',
    sendButtonCandidates: [
      'button[aria-label="Send Message"]',
      'button[aria-label="Send message"]',
      'button[aria-label*="Send" i]',
    ],
    stopButtonCandidates: [
      'button[aria-label="Stop response"]',
      'button[aria-label*="Stop" i]',
    ],
    assistantMessageCandidates: [
      '.font-claude-message',
      'div[class*="font-claude"]',
      '[data-is-streaming]',
    ],
    // Copy button next to assistant messages on claude.ai.
    copyButtonCandidates: [
      'button[data-testid="action-bar-copy"]',
      'button[aria-label="Copy"]',
      'button[aria-label*="Copy" i]',
    ],
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitFor(selector, timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = document.querySelector(selector);
      if (el) return el;
      await sleep(80);
    }
    return null;
  }

  function queryAny(selectors) {
    for (const s of selectors) {
      const el = document.querySelector(s);
      if (el) return el;
    }
    return null;
  }

  function queryAllAny(selectors) {
    for (const s of selectors) {
      const els = document.querySelectorAll(s);
      if (els.length > 0) return els;
    }
    return [];
  }

  function insertTextIntoEditor(el, text) {
    el.focus();
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    try {
      if (document.execCommand('insertText', false, text)) return true;
    } catch (_) {
      // fall through
    }
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const ev = new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(ev);
      return true;
    } catch (_) {
      return false;
    }
  }

  function clearEditor(el) {
    el.focus();
    try {
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
    } catch (_) {
      // ProseMirror will replace content on insert anyway.
    }
  }

  async function sendPrompt(text) {
    const input = await waitFor(SELECTORS.input);
    if (!input) throw new Error('Claude input editor not found.');

    clearEditor(input);
    if (!insertTextIntoEditor(input, text)) {
      throw new Error('Failed to insert text into Claude editor.');
    }

    await sleep(150);

    let sendBtn = null;
    for (let i = 0; i < 30; i++) {
      sendBtn = queryAny(SELECTORS.sendButtonCandidates);
      if (sendBtn && !sendBtn.disabled) break;
      await sleep(80);
    }
    if (!sendBtn) throw new Error('Claude send button not found.');
    if (sendBtn.disabled) {
      throw new Error('Claude send button disabled — prompt may not have registered.');
    }
    sendBtn.click();
    return true;
  }

  function readLatestAssistantMessage() {
    const messages = queryAllAny(SELECTORS.assistantMessageCandidates);
    const count = messages.length;
    if (count === 0) return { text: '', done: true, count: 0 };
    const last = messages[count - 1];
    const innerText = (last.innerText || '').trim();
    const textContent = (last.textContent || '').trim();
    const text = textContent.length > innerText.length * 1.05 ? textContent : innerText;
    const streaming =
      !!queryAny(SELECTORS.stopButtonCandidates) ||
      !!document.querySelector('[data-is-streaming="true"]');
    return { text, done: !streaming, count };
  }

  function findCopyButtonNear(assistantEl) {
    if (!assistantEl) return null;
    for (const sel of SELECTORS.copyButtonCandidates) {
      const local = assistantEl.querySelector(sel);
      if (local) return local;
    }
    let node = assistantEl.parentElement;
    for (let i = 0; i < 6 && node; i++) {
      for (const sel of SELECTORS.copyButtonCandidates) {
        const btn = node.querySelector(sel);
        if (btn) return btn;
      }
      node = node.parentElement;
    }
    return null;
  }

  async function readLatestViaCopyButton() {
    const messages = queryAllAny(SELECTORS.assistantMessageCandidates);
    if (messages.length === 0) return null;
    const last = messages[messages.length - 1];
    const copyBtn = findCopyButtonNear(last);
    if (!copyBtn) return null;

    let original = null;
    try { original = await navigator.clipboard.readText(); } catch (_) {}

    copyBtn.click();
    await sleep(120);

    let captured = null;
    try { captured = await navigator.clipboard.readText(); }
    catch (_) { return null; }

    if (original !== null && captured !== original) {
      try { await navigator.clipboard.writeText(original); } catch (_) {}
    }
    return captured && captured.trim() ? captured : null;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      try {
        if (msg?.type === 'send_prompt') {
          await sendPrompt(String(msg.text ?? ''));
          sendResponse({ ok: true });
        } else if (msg?.type === 'read_latest') {
          const r = readLatestAssistantMessage();
          let text = r.text;
          if (r.done && r.count > 0) {
            try {
              const copied = await readLatestViaCopyButton();
              if (copied && copied.length > r.text.length * 0.9) {
                text = copied;
              }
            } catch (_) {}
          }
          sendResponse({ ok: true, ...r, text });
        } else if (msg?.type === 'ping') {
          sendResponse({ ok: true, pong: true });
        } else {
          sendResponse({ ok: false, error: 'unknown message type' });
        }
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    })();
    return true;
  });

  console.log('[Command Panel] Claude content script loaded on', location.hostname);
})();
