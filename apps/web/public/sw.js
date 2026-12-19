/** Serve only a reconnect page offline. Never store authenticated HTML or chat data. */
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.mode !== "navigate" || event.request.method !== "GET" ||
      url.origin !== self.location.origin || !/^\/bots(?:\/|$)/.test(url.pathname)) return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Loomy is offline</title><body style="font:1rem system-ui;text-align:center;margin:20vh auto;padding:1rem;background:#fffaf0;color:#241c1a">
    <h1>Loomy is offline</h1><p>Reconnect to see your conversations.</p><a href="">Try again</a></body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  )));
});

self.addEventListener("push", event => {
  const { botId, body, tag } = event.data.json();
  event.waitUntil(self.registration.showNotification("Loomy", {
    body, tag, icon: "/loomy-192.png", data: { botId },
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil(openChat(event.notification.data?.botId));
});

/** Only navigate to a Loomy conversation. Preserve drafts in unrelated open windows. */
async function openChat(botId) {
  const path = /^[a-f0-9-]{36}$/i.test(botId) ? "/bots/" + botId : "/bots";
  const url = new URL(path, self.location.origin).href;
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const existing = windows.find(client => client.url === url);
  if (existing) return existing.focus();
  return self.clients.openWindow(url);
}
