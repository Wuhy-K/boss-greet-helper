// BOSS 打招呼助手 —— background service worker
// 作用：转发 content script 发出的跨域 API 请求（绕过页面 CORS）。
// content script 里的 chrome.runtime.sendMessage({ type: 'bghHttpPost', ... }) 会走到这里。

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'bghHttpPost') return false; // 不是我们的消息，让给别的监听器

  const { url, headers, body, timeout } = msg;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout || 60000);

  fetch(url, {
    method: 'POST',
    headers: headers,
    body: body,
    signal: ac.signal,
    credentials: 'omit'
  })
    .then(async (r) => {
      clearTimeout(timer);
      const text = await r.text();
      sendResponse({ status: r.status, text: text });
    })
    .catch((e) => {
      clearTimeout(timer);
      sendResponse({ error: (e && e.message) || String(e) });
    });

  return true; // 表示 sendResponse 会异步调用
});
