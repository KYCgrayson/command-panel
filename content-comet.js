// Command Panel — content script for perplexity.ai (Comet's underlying engine).
//
// DOM notes (Perplexity, verified May 2026):
//   - Input: usually a <textarea> with placeholder containing "Ask"; on
//     follow-up turns it may switch to a contenteditable div.
//   - Send: <button> next to input, often with aria-label like "Submit",
//     sometimes just an arrow icon — fall back to "the submit-looking button
//     adjacent to the input".
//   - Stop: appears while answer streams; aria-label contains "Stop".
//   - Assistant message: rendered as markdown inside `.prose`, possibly
//     wrapped in `[data-testid*=answer]` or a generic article container.
//
// @-tab feature: keystroke-triggered (typing `@` opens autocomplete and lets
//   user pick another open tab; selecting creates a chip). Paste-injected
//   `@xxx` text MAY be parsed when the message is sent — TBD whether this
//   triggers the same cross-tab read. We start with paste injection; if it
//   doesn't trigger @-resolution, we'll add a keystroke-injection fallback.

(() => {
  if (window.__commandPanelCometLoaded__) return;
  window.__commandPanelCometLoaded__ = true;

  const SELECTORS = {
    inputCandidates: [
      'textarea[placeholder*="Ask" i]',
      'textarea[placeholder*="follow" i]',
      'textarea[placeholder*="問" i]',
      'textarea[placeholder*="提問" i]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      'textarea',
    ],
    sendButtonCandidates: [
      'button[aria-label*="Submit" i]',
      'button[aria-label*="Send" i]',
      'button[data-testid*="submit" i]',
      'button[type="submit"]',
    ],
    stopButtonCandidates: [
      'button[aria-label*="Stop" i]',
    ],
    assistantMessageCandidates: [
      '[data-testid*="answer" i] .prose',
      '[data-testid*="answer" i]',
      '.prose',
      'div[role="article"]',
    ],
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  async function waitForAny(selectors, timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = queryAny(selectors);
      if (el) return el;
      await sleep(80);
    }
    return null;
  }

  // Find the submit button "near" the input, since Perplexity sometimes uses
  // an icon-only button without aria-label.
  function findSubmitButtonNear(inputEl) {
    const labelled = queryAny(SELECTORS.sendButtonCandidates);
    if (labelled) return labelled;
    if (!inputEl) return null;
    const form = inputEl.closest('form');
    if (form) {
      const btn = form.querySelector('button[type="submit"], button:not([type])');
      if (btn) return btn;
    }
    // Fallback: closest button to the input in the same parent chain.
    let node = inputEl.parentElement;
    for (let i = 0; i < 6 && node; i++) {
      const btn = node.querySelector('button[type="submit"]') || node.querySelector('button');
      if (btn) return btn;
      node = node.parentElement;
    }
    return null;
  }

  async function setTextareaValue(el, text) {
    el.focus();
    const proto = window.HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(80);
    return (el.value || '').includes(text.slice(0, Math.min(40, text.length)));
  }

  async function insertIntoContentEditable(el, text) {
    el.focus();
    const sel = window.getSelection();
    if (sel) {
      const r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
    }
    const probe = text.slice(0, Math.min(40, text.length));
    const ok = () => (el.innerText || '').includes(probe);

    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      await sleep(80);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
      await sleep(80);
      if (ok()) return true;
    } catch (_) {}

    try {
      if (document.execCommand('insertText', false, text)) {
        await sleep(80);
        if (ok()) return true;
      }
    } catch (_) {}

    try {
      el.innerText = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      await sleep(80);
      if (ok()) return true;
    } catch (_) {}

    return false;
  }

  async function clearInput(el) {
    if (el instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      el.focus();
      try {
        document.execCommand('selectAll', false, null);
        document.execCommand('delete', false, null);
      } catch (_) {}
    }
  }

  async function sendPrompt(text) {
    const input = await waitForAny(SELECTORS.inputCandidates);
    if (!input) throw new Error('Perplexity input box not found.');

    await clearInput(input);
    let inserted = false;
    if (input instanceof HTMLTextAreaElement) {
      inserted = await setTextareaValue(input, text);
    } else {
      inserted = await insertIntoContentEditable(input, text);
    }
    if (!inserted) throw new Error('Perplexity input rejected text injection.');

    await sleep(250);

    let sendBtn = null;
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      sendBtn = findSubmitButtonNear(input);
      if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true') break;
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      await sleep(150);
    }
    if (!sendBtn) throw new Error('Perplexity send button not found.');
    if (sendBtn.disabled || sendBtn.getAttribute('aria-disabled') === 'true') {
      const preview = (input.value || input.innerText || '').slice(0, 60);
      throw new Error(`Perplexity send button stayed disabled. Editor preview: "${preview}".`);
    }
    sendBtn.click();
    return true;
  }

  function readLatestAssistantMessage() {
    const messages = queryAllAny(SELECTORS.assistantMessageCandidates);
    const count = messages.length;
    if (count === 0) return { text: '', done: true, count: 0 };
    const last = messages[count - 1];
    const text = (last.innerText || last.textContent || '').trim();
    const streaming = !!queryAny(SELECTORS.stopButtonCandidates);
    return { text, done: !streaming, count };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      try {
        if (msg?.type === 'send_prompt') {
          await sendPrompt(String(msg.text ?? ''));
          sendResponse({ ok: true });
        } else if (msg?.type === 'read_latest') {
          const r = readLatestAssistantMessage();
          sendResponse({ ok: true, ...r });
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

  console.log('[Command Panel] Comet/Perplexity content script loaded on', location.hostname);
})();
