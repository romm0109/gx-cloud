/* gx Cloud service worker: shows web push notifications and opens their link on click. */
self.addEventListener('push', (event) => {
  let d = {};
  try {
    d = event.data ? event.data.json() : {};
  } catch {
    d = { body: event.data ? event.data.text() : undefined };
  }
  event.waitUntil(
    self.registration.showNotification(d.title || 'gx Cloud', {
      body: d.body,
      tag: d.tag,
      data: { url: d.url || '/notifications' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(
    (event.notification.data && event.notification.data.url) || '/',
    self.location.origin,
  ).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      const exact = windows.find((c) => c.url === url);
      if (exact) return exact.focus();
      const sameOrigin = windows.find(
        (c) => new URL(c.url).origin === new URL(url).origin && 'navigate' in c,
      );
      if (sameOrigin) {
        try {
          // navigate() only works for a page this worker controls.
          const navigated = await sameOrigin.navigate(url);
          if (navigated) return navigated.focus();
        } catch {
          /* fall through to a new window */
        }
      }
      return self.clients.openWindow(url);
    })(),
  );
});
