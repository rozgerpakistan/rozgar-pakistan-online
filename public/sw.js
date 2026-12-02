'use strict';
/* Rozgar Pakistan — service worker for Web Push (link version).
   Scope is the site root, so registration from '/' works.
   NOTE: Android WebView does NOT support Web Push — the APK can only get
   closed-app notifications via FCM (see ../rozgar-pakistan-apk/fcm-integration/). */
self.addEventListener('push', function (e) {
  var data = {};
  try { data = e.data ? e.data.json() : {}; } catch (err) { data = {}; }
  var title = data.title || 'Rozgar Pakistan';
  var body = data.body || 'Rozgar Pakistan';
  var options = {
    body: body,
    icon: '/logo-icon.png',
    badge: '/logo-badge.png',
    silent: false,
    tag: data.tag || 'rp',
    vibrate: [200, 100, 200],
    data: { url: data.url || '/' }
  };
  e.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if ('focus' in c) {
          try { c.navigate(url); } catch (err) {}
          return c.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(url);
    })
  );
});
