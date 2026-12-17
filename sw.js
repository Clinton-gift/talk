// Talk service worker: shows new-message and call alerts and opens the chat when one is tapped.
self.addEventListener('install', function () { self.skipWaiting() });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()) });

self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {} } catch (x) { d = { body: e.data ? e.data.text() : '' } }
  var title = d.title || 'Talk';
  var opts = {
    body: d.body || 'New message',
    tag: d.tag || 'talk',
    renotify: true,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { chat: d.chat || null, call: d.call || null }
  };
  // an incoming call stays on screen and buzzes until it is tapped or the call ends
  if (d.ring) { opts.requireInteraction = true; opts.vibrate = [500, 250, 500, 250, 500, 250, 500] }
  e.waitUntil(self.registration.showNotification(title, opts));
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var chat = e.notification.data && e.notification.data.chat;
  var call = e.notification.data && e.notification.data.call;
  var url = '/' + (chat ? '?chat=' + encodeURIComponent(chat) : '');
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (new URL(c.url).origin === self.location.origin) {
        c.postMessage({ type: 'open-chat', chat: chat });
        if (call) c.postMessage({ type: 'open-call', call: call });
        return c.focus();
      }
    }
    return self.clients.openWindow(url);
  }));
});

// The browser replaced this device's push address: save the new one for the same person.
self.addEventListener('pushsubscriptionchange', function (e) {
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    list.forEach(function (c) { c.postMessage({ type: 'push-renew' }) });
  }));
});
