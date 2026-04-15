// Command Panel PoC — popup logic.
// Finds an open ChatGPT tab, messages its content script, and shows results.

const statusEl = document.getElementById('status');
const responseEl = document.getElementById('response');
const responseBody = document.getElementById('response-body');
const promptEl = document.getElementById('prompt');
const sendBtn = document.getElementById('send');
const readBtn = document.getElementById('read');

const CHATGPT_URL_PATTERNS = [
  'https://chatgpt.com/*',
  'https://chat.openai.com/*',
];

function setStatus(msg, type = '') {
  statusEl.textContent = msg;
  statusEl.className = 'status ' + type;
}

function showResponse(text) {
  responseBody.textContent = text;
  responseEl.classList.add('visible');
}

async function findChatGPTTab() {
  const tabs = await chrome.tabs.query({ url: CHATGPT_URL_PATTERNS });
  if (tabs.length === 0) {
    throw new Error('No ChatGPT tab found. Open chatgpt.com in a tab first.');
  }
  // Prefer the most recently active tab if several exist.
  tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return tabs[0];
}

async function sendToContentScript(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (e) {
    // Typical cause: content script not injected (page loaded before extension
    // was installed, or we're on a page outside the matches). Try injecting
    // it on the fly, then retry once.
    if (/Receiving end does not exist/i.test(e.message)) {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content-chatgpt.js'],
      });
      return await chrome.tabs.sendMessage(tabId, message);
    }
    throw e;
  }
}

sendBtn.addEventListener('click', async () => {
  const text = promptEl.value.trim();
  if (!text) {
    setStatus('Type a prompt first.', 'error');
    return;
  }
  sendBtn.disabled = true;
  setStatus('Locating ChatGPT tab...');
  try {
    const tab = await findChatGPTTab();
    setStatus(`Injecting into tab #${tab.id}...`);
    const result = await sendToContentScript(tab.id, {
      type: 'send_prompt',
      text,
    });
    if (result?.ok) {
      setStatus('Prompt sent. Click "Read latest reply" once ChatGPT finishes.', 'success');
    } else {
      setStatus('Failed: ' + (result?.error ?? 'unknown error'), 'error');
    }
  } catch (e) {
    setStatus('Error: ' + e.message, 'error');
  } finally {
    sendBtn.disabled = false;
  }
});

readBtn.addEventListener('click', async () => {
  readBtn.disabled = true;
  setStatus('Reading latest reply...');
  try {
    const tab = await findChatGPTTab();
    const result = await sendToContentScript(tab.id, { type: 'read_latest' });
    if (result?.ok) {
      showResponse(result.text || '(no assistant message found yet)');
      const doneLabel = result.done ? 'complete' : 'still streaming';
      setStatus(`Read OK (${doneLabel}).`, 'success');
    } else {
      setStatus('Failed: ' + (result?.error ?? 'unknown'), 'error');
    }
  } catch (e) {
    setStatus('Error: ' + e.message, 'error');
  } finally {
    readBtn.disabled = false;
  }
});
