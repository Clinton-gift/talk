// Talk service worker: shows new-message and call alerts and opens the chat when one is tapped.
var ACK_URL = 'https://uuynhlxczexlqtiaivhz.supabase.co/functions/v1/send-push';
var STATE = 'talk-state', ME_KEY = '/__talk_me';
self.addEventListener('install', function () { self.skipWaiting() });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()) });

// who is logged in on this device right now ('' = nobody, null = not known yet); the page keeps it up to date
function whoIsIn() {
  return caches.open(STATE).then(function (c) { return c.match(ME_KEY) })
    .then(function (r) { return r ? r.text() : null }).catch(function () { return null });
}

// the language picked in Talk ('fr' or 'en'); the page keeps it up to date
function langIs() {
  return caches.open(STATE).then(function (c) { return c.match('/__talk_lang') })
    .then(function (r) { return r ? r.text() : 'en' }).catch(function () { return 'en' });
}
var FR = {
  'New message': 'Nouveau message', 'New message. Log in to Talk to read it.': 'Nouveau message. Connectez-vous à Talk pour le lire.',
  'Incoming call. Log in to Talk to answer.': 'Appel entrant. Connectez-vous à Talk pour répondre.',
  'Incoming voice call': 'Appel vocal entrant', 'Incoming video call': 'Appel vidéo entrant', 'Missed voice call': 'Appel vocal manqué', 'Missed video call': 'Appel vidéo manqué',
  'Sticker': 'Autocollant', 'Photo': 'Photo', 'Voice message': 'Message vocal', 'Video': 'Vidéo', 'Answer': 'Répondre'
};
var FRG = { 'Tic-tac-toe': 'au morpion', 'tic-tac-toe': 'au morpion', 'Connect Four': 'au Puissance 4', 'Ludo': 'au Ludo', 'Songo': 'au Songo', 'the word game': 'au jeu de mots', 'the wizard duel': 'au duel de sorciers', 'a game': 'à un jeu' };
// an alert's words in French; anything else (people's own messages) is left as it is
function frText(t) {
  if (!t) return t;
  if (FR[t]) return FR[t];
  var m = t.match(/^(\S+ )(.+)$/);
  if (!m) return t;
  if (FR[m[2]]) return m[1] + FR[m[2]];
  var c = m[2].match(/^(Photo|Video|Voice message): ([\s\S]*)$/);
  if (c) return m[1] + FR[c[1]] + ' : ' + c[2];
  var g = m[2].match(/^Wants to play (.+)\. Open Talk to accept\.$/);
  if (g) return m[1] + 'Veut jouer ' + (FRG[g[1]] || g[1]) + '. Ouvrez Talk pour accepter.';
  return t;
}

self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {} } catch (x) { d = { body: e.data ? e.data.text() : '' } }
  e.waitUntil(Promise.all([whoIsIn(), langIs()]).then(function (got) {
    var me = got[0], fr = got[1] === 'fr';
    var jobs = [];
    // logged out here, or someone else is logged in: say only that something arrived
    var hide = !!d.to && me !== null && me !== d.to;
    var title = hide ? 'Talk' : (d.title || 'Talk');
    var opts = {
      body: hide ? (d.ring ? 'Incoming call. Log in to Talk to answer.' : 'New message. Log in to Talk to read it.') : (d.body || 'New message'),
      tag: d.tag || 'talk',
      renotify: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      timestamp: Date.now(),
      data: { chat: hide ? null : (d.chat || null), call: hide ? null : (d.call || null) }
    };
    // an incoming call stays on screen, and is sent again every few seconds so it keeps ringing
    if (d.ring) {
      opts.requireInteraction = true;
      opts.vibrate = [800, 400, 800, 400, 800, 400, 800];
      if (!hide) opts.actions = [{ action: 'answer', title: 'Answer' }];
    } else {
      opts.vibrate = [200, 100, 200];
    }
    if (fr) { opts.body = frText(opts.body); if (opts.actions) opts.actions[0].title = 'Répondre' }
    jobs.push(self.registration.showNotification(title, opts));
    // tell the sender's ticks that the message reached this phone
    if (!hide && d.ack && d.ack.t) {
      jobs.push(fetch(ACK_URL, { method: 'POST', mode: 'no-cors', body: JSON.stringify({ ack: d.ack }) }).catch(function () {}));
    }
    return Promise.all(jobs);
  }));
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
