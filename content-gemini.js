// Command Panel — content script for gemini.google.com.
//
// DOM notes (Gemini web UI, verified 2025-2026):
//   - Input editor: a Quill-based contenteditable div, `.ql-editor` inside
//     a `<rich-textarea>` custom element.
//   - Send button: <button class="send-button"> with aria-label "Send message".
//   - Stop button: appears while a response is generating; aria-label
//     contains "Stop".
//   - Assistant messages: rendered inside `<model-response>` custom elements;
//     the user-visible text lives under `.model-response-text` or `.markdown`.

(() => {
  if (window.__commandPanelGeminiLoaded__) return;
  window.__commandPanelGeminiLoaded__ = true;

  const SELECTORS = {
    inputCandidates: [
      'rich-textarea div.ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
    ],
    sendButtonCandidates: [
      'button.send-button',
      'button[aria-label="Send message"]',
      'button[aria-label*="Send" i]',
    ],
    stopButtonCandidates: [
      'button[aria-label="Stop generating"]',
      'button[aria-label*="Stop" i]',
    ],
    assistantMessageCandidates: [
      'model-response .model-response-text',
      'model-response .markdown',
      'model-response',
      'message-content',
    ],
    // Copy button candidates inside a Gemini model-response. Gemini's overflow
    // menu has a Copy entry; some versions also expose a direct copy icon
    // button with aria-label or data-test attributes.
    copyButtonCandidates: [
      'button[data-test-id="copy-button"]',
      'button[aria-label*="Copy" i]',
      'button[aria-label*="複製" i]',
      'button[aria-label*="拷貝" i]',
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

  // Insert text into a Quill editor and verify it actually landed.
  // Quill silently drops execCommand sometimes, so we always re-check the
  // editor's text and fall back to other methods if it didn't take.
  async function insertTextIntoEditor(el, text) {
    el.focus();

    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    const probe = text.slice(0, Math.min(40, text.length));
    const looksInserted = () => (el.innerText || '').includes(probe);

    // Attempt 1: paste event (Quill handles this most reliably).
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const ev = new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(ev);
      await sleep(80);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
      await sleep(80);
      if (looksInserted()) return true;
    } catch (_) {}

    // Attempt 2: execCommand insertText.
    try {
      if (document.execCommand('insertText', false, text)) {
        await sleep(80);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        await sleep(80);
        if (looksInserted()) return true;
      }
    } catch (_) {}

    // Attempt 3: direct DOM mutation + synthetic input.
    try {
      const p = document.createElement('p');
      p.textContent = text;
      el.innerHTML = '';
      el.appendChild(p);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      await sleep(120);
      if (looksInserted()) return true;
    } catch (_) {}

    return false;
  }

  function clearEditor(el) {
    el.focus();
    try {
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
    } catch (_) {
      // Quill will replace content on insert.
    }
  }

  async function sendPrompt(text) {
    const input = await waitForAny(SELECTORS.inputCandidates);
    if (!input) throw new Error('Gemini input editor not found.');

    clearEditor(input);
    const inserted = await insertTextIntoEditor(input, text);
    if (!inserted) {
      throw new Error('Gemini editor rejected text injection (all 3 strategies failed).');
    }

    // Give React/Quill time to re-render the send button's enabled state.
    // Long prompts (the moderator's full system prompt) take longer to register.
    await sleep(250);

    let sendBtn = null;
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      sendBtn = queryAny(SELECTORS.sendButtonCandidates);
      if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true') {
        break;
      }
      // If the button is still disabled, nudge the editor with another input
      // event — sometimes Gemini needs a kick.
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      await sleep(150);
    }
    if (!sendBtn) throw new Error('Gemini send button not found.');
    if (sendBtn.disabled || sendBtn.getAttribute('aria-disabled') === 'true') {
      const editorPreview = (input.innerText || '').slice(0, 60);
      throw new Error(
        `Gemini send button stayed disabled after 6s. Editor content preview: "${editorPreview}". This usually means Quill didn't register our text injection.`
      );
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
    const streaming = !!queryAny(SELECTORS.stopButtonCandidates);
    return { text, done: !streaming, count };
  }

  // For Gemini, the copy button often lives inside the <model-response>
  // element rather than the inner .markdown. Walk up to find it.
  function findCopyButtonNear(assistantEl) {
    if (!assistantEl) return null;
    let modelResponseEl =
      assistantEl.closest('model-response') || assistantEl;
    for (const sel of SELECTORS.copyButtonCandidates) {
      const local = modelResponseEl.querySelector(sel);
      if (local) return local;
    }
    let node = modelResponseEl.parentElement;
    for (let i = 0; i < 4 && node; i++) {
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
    await sleep(150);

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

  console.log('[Command Panel] Gemini content script loaded on', location.hostname);
})();
