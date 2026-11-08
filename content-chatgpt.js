// Command Panel PoC — content script for chatgpt.com.
//
// Responsibilities:
//   1. Insert a prompt into the ProseMirror input box.
//   2. Click the send button.
//   3. Read the latest assistant message and whether it is still streaming.
//
// DOM notes (ChatGPT web UI, verified 2024-2025):
//   - Input editor: #prompt-textarea is a contenteditable <div> backed by ProseMirror.
//     Setting .value or .innerText does NOT register as input. We must dispatch
//     real input events (execCommand or a paste ClipboardEvent).
//   - Send button: [data-testid="send-button"], disabled until input is non-empty.
//   - Stop button: [data-testid="stop-button"], visible only while streaming.
//   - Assistant messages: [data-message-author-role="assistant"].

(() => {
  // Guard against double-injection (content script re-run + executeScript fallback).
  if (window.__commandPanelLoaded__) return;
  window.__commandPanelLoaded__ = true;

  const SELECTORS = {
    input: '#prompt-textarea',
    sendButton: 'button[data-testid="send-button"]',
    stopButton: 'button[data-testid="stop-button"]',
    assistantMessages: '[data-message-author-role="assistant"]',
    // Copy button candidates inside an assistant message turn. ChatGPT's
    // copy-message button has aria-label="Copy" or data-testid="copy-turn-action-button".
    copyButtonCandidates: [
      'button[data-testid="copy-turn-action-button"]',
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

  // Insert `text` into a contenteditable element in a way ProseMirror accepts.
  // Tries execCommand first (simplest, still works in Chromium), falls back to
  // a synthetic paste event.
  function insertTextIntoEditor(el, text) {
    el.focus();

    // Put the caret at the end in case there is leftover content.
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    // Attempt 1: execCommand. Deprecated per spec but still supported by Chrome
    // and correctly triggers ProseMirror's input handlers.
    try {
      if (document.execCommand('insertText', false, text)) return true;
    } catch (_) {
      // fall through
    }

    // Attempt 2: synthetic paste via ClipboardEvent + DataTransfer.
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
      // Best-effort; ProseMirror will replace content on insert anyway.
    }
  }

  async function sendPrompt(text) {
    const input = await waitFor(SELECTORS.input);
    if (!input) throw new Error('ChatGPT input textarea not found on this page.');

    clearEditor(input);
    const ok = insertTextIntoEditor(input, text);
    if (!ok) throw new Error('Failed to insert text into the editor.');

    // Give React/ProseMirror a beat to enable the send button.
    await sleep(120);

    const sendBtn = await waitFor(SELECTORS.sendButton, 3000);
    if (!sendBtn) {
      throw new Error(
        'Send button not found. A previous response may still be generating.'
      );
    }
    if (sendBtn.disabled) {
      // Wait briefly for it to enable, then retry.
      for (let i = 0; i < 20 && sendBtn.disabled; i++) await sleep(50);
      if (sendBtn.disabled) {
        throw new Error('Send button is disabled — prompt may not have registered.');
      }
    }
    sendBtn.click();
    return true;
  }

  function readLatestAssistantMessage() {
    const messages = document.querySelectorAll(SELECTORS.assistantMessages);
    const count = messages.length;
    if (count === 0) return { text: '', done: true, count: 0 };
    const last = messages[count - 1];
    const innerText = (last.innerText || '').trim();
    const textContent = (last.textContent || '').trim();
    const text = textContent.length > innerText.length * 1.05 ? textContent : innerText;
    const streaming = !!document.querySelector(SELECTORS.stopButton);
    return { text, done: !streaming, count };
  }

  // Copy-button strategy: click the assistant message's "Copy" button, which
  // writes the FULL markdown to the clipboard regardless of virtualization or
  // hidden CSS. We preserve the user's original clipboard value, swap in the
  // assistant text, read it, then restore. Returns null if the button isn't
  // found or clipboard access fails — caller should fall back to DOM scrape.
  function findCopyButtonNear(assistantEl) {
    if (!assistantEl) return null;
    // Look inside the message turn first.
    for (const sel of SELECTORS.copyButtonCandidates) {
      const local = assistantEl.querySelector(sel);
      if (local) return local;
    }
    // Walk up — copy buttons sometimes live in the parent turn container.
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
    const messages = document.querySelectorAll(SELECTORS.assistantMessages);
    if (messages.length === 0) return null;
    const last = messages[messages.length - 1];
    const copyBtn = findCopyButtonNear(last);
    if (!copyBtn) return null;

    // Save original clipboard so we don't trash the user's value.
    let original = null;
    try {
      original = await navigator.clipboard.readText();
    } catch (_) {
      // No read permission or no focus — keep going; if click works we still
      // get the text, we just can't restore.
    }

    copyBtn.click();
    await sleep(120);

    let captured = null;
    try {
      captured = await navigator.clipboard.readText();
    } catch (_) {
      return null;
    }

    // Restore user's clipboard (best effort).
    if (original !== null && captured !== original) {
      try {
        await navigator.clipboard.writeText(original);
      } catch (_) {}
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
          const { text: domText, done, count } = readLatestAssistantMessage();
          // Only attempt copy-button read once streaming finishes — copy
          // button often isn't rendered while a response is streaming, and
          // clicking it mid-stream may copy partial content.
          let text = domText;
          if (done && count > 0) {
            try {
              const copied = await readLatestViaCopyButton();
              if (copied && copied.length > domText.length * 0.9) {
                text = copied;
              }
            } catch (_) {}
          }
          sendResponse({ ok: true, text, done, count });
        } else if (msg?.type === 'ping') {
          sendResponse({ ok: true, pong: true });
        } else {
          sendResponse({ ok: false, error: 'Unknown message type.' });
        }
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    })();
    // Keep the message channel open for the async sendResponse above.
    return true;
  });

  console.log('[Command Panel PoC] content script loaded on', location.hostname);
})();
