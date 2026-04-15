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
    if (messages.length === 0) return { text: '', done: true };
    const last = messages[messages.length - 1];
    const text = (last.innerText || last.textContent || '').trim();
    // If the stop button exists, a response is still streaming.
    const streaming = !!document.querySelector(SELECTORS.stopButton);
    return { text, done: !streaming };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      try {
        if (msg?.type === 'send_prompt') {
          await sendPrompt(String(msg.text ?? ''));
          sendResponse({ ok: true });
        } else if (msg?.type === 'read_latest') {
          const { text, done } = readLatestAssistantMessage();
          sendResponse({ ok: true, text, done });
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
