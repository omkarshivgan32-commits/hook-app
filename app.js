'use strict';
/* Hook: plays the best part of a song through Spotify.
   Uses Spotify's Authorization Code + PKCE flow (no secret needed). */

const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = ms => { const t = Math.max(0, Math.round((ms || 0) / 1000)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} }
};

const REDIRECT = new URL('./', location.href).href; // this page's folder, must match the dashboard exactly
const SCOPES = 'user-read-playback-state user-modify-playback-state playlist-modify-private';
const S = { results: [], lists: [], est: {}, list: 'results', mode: 'best', len: 20, queue: [], cur: null, msg: '' };
const P = { playing: false, pos: 0, ref: 0, end: 0, busy: false, began: 0, polling: false };

const saved = LS.get('hook.data', {});
S.lists = saved.lists || [];
S.est = saved.est || {};
const persist = () => LS.set('hook.data', { lists: S.lists, est: S.est });
function setMsg(m) { S.msg = m || ''; $('#msg').textContent = S.msg; }

/* ---------- Spotify sign-in (PKCE) ---------- */
const clientId = () => LS.get('hook.client', '');
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rand = n => { const a = new Uint8Array(n); crypto.getRandomValues(a); return b64(a); };

async function signIn() {
  const v = rand(64), st = rand(16);
  LS.set('hook.pkce', { v, st });
  const ch = b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)));
  location.href = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    response_type: 'code', client_id: clientId(), scope: SCOPES, redirect_uri: REDIRECT,
    code_challenge_method: 'S256', code_challenge: ch, state: st
  });
}
async function tokenRequest(body, first) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error_description || j.error || 'token'); e.code = j.error || 'token'; throw e; }
  const old = LS.get('hook.tok', {});
  LS.set('hook.tok', {
    access: j.access_token,
    refresh: j.refresh_token || old.refresh,
    exp: Date.now() + (j.expires_in || 3600) * 1000,
    authAt: first ? Date.now() : (old.authAt || Date.now())
  });
}
async function handleCallback() {
  const p = new URLSearchParams(location.search);
  if (!p.has('code') && !p.has('error')) return;
  const code = p.get('code'), err = p.get('error'), state = p.get('state');
  history.replaceState({}, '', REDIRECT);
  if (err) { setMsg('Spotify sign-in was cancelled or refused (' + err + ').'); return; }
  const pk = LS.get('hook.pkce', null);
  LS.del('hook.pkce');
  if (!pk || pk.st !== state) { setMsg('Sign-in didn’t match. Please sign in again.'); return; }
  try {
    await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId(), code_verifier: pk.v }, true);
  } catch (e) { setMsg('Spotify refused the sign-in (' + e.code + '). Check that the Redirect URI in your dashboard matches exactly.'); }
}
let refreshing = null;
async function getToken() {
  const t = LS.get('hook.tok', null);
  if (!t || !t.refresh) { const e = new Error('signed_out'); e.code = 'signed_out'; throw e; }
  if (t.exp - 60000 > Date.now()) return t.access;
  if (!refreshing) {
    refreshing = tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: clientId() })
      .catch(e => { if (e.code === 'invalid_grant') LS.del('hook.tok'); throw e; }) // refresh tokens expire after 6 months: sign in again, no retry
      .finally(() => { refreshing = null; });
  }
  await refreshing;
  return LS.get('hook.tok', {}).access;
}
async function api(path, opt = {}) {
  let tok;
  try { tok = await getToken(); }
  catch (e) { if (e.code === 'invalid_grant' || e.code === 'signed_out') { e.code = 'signed_out'; showScreen(); } throw e; }
  const r = await fetch('https://api.spotify.com/v1' + path, {
    method: opt.method || 'GET',
    headers: Object.assign({ Authorization: 'Bearer ' + tok }, opt.body ? { 'Content-Type': 'application/json' } : {}),
    body: opt.body ? JSON.stringify(opt.body) : undefined
  });
  if (r.status === 204) return null;
  let j = null; try { j = await r.json(); } catch (e) {}
  if (!r.ok) {
    const e = new Error((j && j.error && j.error.message) || r.statusText || 'Request failed');
    e.status = r.status; e.reason = j && j.error && j.error.reason; e.retry = r.headers.get('Retry-After');
    throw e;
  }
  return j;
}
function fail(e) {
  const m = String((e && e.message) || '');
  if (e && e.code === 'signed_out') setMsg('Your Spotify sign-in expired. Please sign in again.');
  else if (e && e.nodev) setMsg('No Spotify device found. Open the Spotify app on this phone or another device, play any song for a second, then try again.');
  else if (e && e.status === 401) { LS.del('hook.tok'); showScreen(); setMsg('Your Spotify sign-in expired. Please sign in again.'); }
  else if (e && e.status === 403 && /premium/i.test(m + (e.reason || ''))) setMsg('Playback control needs Spotify Premium.');
  else if (e && e.status === 403) setMsg('Spotify refused this. If it says the user isn’t registered, add your account under User Management in the developer dashboard.');
  else if (e && e.status === 429) setMsg('Spotify is asking us to slow down. Wait ' + (e.retry || 'a few') + ' seconds and try again.');
  else if (e && e.name === 'TypeError') setMsg('Can’t reach Spotify. Check your internet connection.');
  else setMsg('Spotify said: ' + (m.slice(0, 160) || 'something went wrong.'));
}

/* ---------- Search, playback, playlists ---------- */
function toTrack(t) {
  return { uri: t.uri, name: t.name, artist: (t.artists || []).map(a => a.name).join(', '), dur: t.duration_ms || 0 };
}
async function search(q) {
  setMsg('Searching…');
  try {
    const j = await api('/search?' + new URLSearchParams({ q, type: 'track', limit: 10 }));
    S.results = ((j && j.tracks && j.tracks.items) || []).filter(t => t && t.is_playable !== false).map(toTrack);
    S.list = 'results';
    setMsg(S.results.length ? '' : 'No songs found. Try adding the artist’s name.');
  } catch (e) { fail(e); }
  render();
}
async function startPlay(uri, pos) {
  const body = { uris: [uri], position_ms: pos };
  try { await api('/me/player/play', { method: 'PUT', body }); }
  catch (e) {
    if (e.status !== 404) throw e;
    const d = await api('/me/player/devices');
    const dev = ((d && d.devices) || []).find(x => !x.is_restricted);
    if (!dev) { const n = new Error('NO_DEVICE'); n.nodev = true; throw n; }
    await api('/me/player/play?device_id=' + encodeURIComponent(dev.id), { method: 'PUT', body });
  }
}
function estFor(t) {
  if (S.est[t.uri]) return S.est[t.uri];
  const secs = t.dur / 1000;
  const s = secs < 60 ? 0 : Math.round(Math.min(80, Math.max(15, secs * .25)));
  S.est[t.uri] = { s, src: 'rough' };
  persist();
  return S.est[t.uri];
}
function endFor(t, startMs) { return S.mode === 'best' ? Math.min(t.dur, startMs + S.len * 1000) : t.dur; }
const curPos = () => P.playing ? P.pos + (performance.now() - P.ref) : P.pos;

async function playTrack(t, list) {
  if (P.busy) return;
  P.busy = true; S.queue = list || S.queue; S.cur = t; P.playing = false;
  const startMs = S.mode === 'best' ? estFor(t).s * 1000 : 0;
  setMsg(''); render();
  try {
    await startPlay(t.uri, startMs);
    P.pos = startMs; P.ref = performance.now(); P.began = performance.now(); P.playing = true; P.end = endFor(t, startMs);
  } catch (e) { fail(e); }
  P.busy = false; render();
}
async function togglePause() {
  if (!S.cur) {
    const q = S.list === 'results' ? S.results : ((S.lists.find(l => l.id === S.list) || {}).items || []);
    if (q.length) playTrack(q[0], q);
    return;
  }
  try {
    if (P.playing) { await api('/me/player/pause', { method: 'PUT' }); P.pos = curPos(); P.playing = false; }
    else { await api('/me/player/play', { method: 'PUT' }); P.ref = performance.now(); P.began = performance.now(); P.playing = true; }
    setMsg('');
  } catch (e) { fail(e); }
  render();
}
function step(d) {
  const q = S.queue; if (!q.length) return;
  const i = q.findIndex(x => x.uri === (S.cur && S.cur.uri));
  playTrack(q[(i + d + q.length) % q.length], q);
}
async function seekTo(ms) {
  try {
    await api('/me/player/seek?position_ms=' + Math.round(ms), { method: 'PUT' });
    P.pos = ms; P.ref = performance.now(); P.began = performance.now(); P.playing = true; P.end = endFor(S.cur, ms);
  } catch (e) { fail(e); }
}
async function nudge(d) {
  const t = S.cur; if (!t) return;
  const e = estFor(t);
  e.s = Math.min(Math.max(0, Math.floor(t.dur / 1000) - S.len), Math.max(0, e.s + d));
  e.src = 'mine'; persist();
  if (P.playing && S.mode === 'best') await seekTo(e.s * 1000);
  render();
}
function markHere() {
  const t = S.cur; if (!t) { setMsg('Play a song first.'); return; }
  S.est[t.uri] = { s: Math.floor(curPos() / 1000), src: 'mine' }; persist();
  setMsg('Saved: the best part of this song now starts at ' + fmt(curPos()) + '.');
  render();
}
async function setMode(m) {
  S.mode = m;
  $('#mBest').setAttribute('aria-pressed', m === 'best'); $('#mFull').setAttribute('aria-pressed', m === 'full');
  const t = S.cur;
  if (t && P.playing) {
    if (m === 'best') await seekTo(estFor(t).s * 1000); else P.end = t.dur;
  }
  render();
}
async function pushList(pl) {
  if (!pl.items.length) { setMsg('Add songs to this playlist first.'); return; }
  setMsg('Creating the playlist in Spotify…');
  try {
    const c = await api('/me/playlists', { method: 'POST', body: { name: pl.name, description: 'Made with Hook', public: false } });
    await api('/playlists/' + c.id + '/items', { method: 'POST', body: { uris: pl.items.slice(0, 100).map(i => i.uri) } });
    setMsg('Saved “' + pl.name + '” to your Spotify playlists.');
  } catch (e) { fail(e); }
}

/* ---------- Timer and sync ---------- */
setInterval(async () => {
  const t = S.cur; if (!t) return;
  const p = curPos();
  if (P.playing && !P.busy && P.end && p >= P.end - 150) {
    if (S.queue.length > 1) step(1);
    else { try { await api('/me/player/pause', { method: 'PUT' }); } catch (e) {} P.playing = false; P.pos = P.end; render(); }
  }
  paint(curPos());
}, 250);
setInterval(async () => { // keep our clock honest with what Spotify is really doing
  if (!P.playing || P.busy || P.polling || performance.now() - P.began < 5000) return;
  P.polling = true;
  try {
    const j = await api('/me/player');
    if (j && j.item && S.cur) {
      if (j.item.uri !== S.cur.uri) { P.playing = false; setMsg('Spotify is playing a different song now. Pick a song here to take control again.'); }
      else { P.pos = j.progress_ms; P.ref = performance.now(); if (!j.is_playing) P.playing = false; }
      render();
    }
  } catch (e) {}
  P.polling = false;
}, 5000);

/* ---------- Drawing ---------- */
function paint(p) {
  const t = S.cur, dur = t ? t.dur : 0;
  $('#pp').textContent = P.playing ? 'Pause' : 'Play';
  if (!t || !dur) { $('#ph').style.left = '0'; $('#hl').style.width = '0'; return; }
  const e = S.est[t.uri];
  $('#ph').style.left = Math.min(100, p / dur * 100) + '%';
  if (e && S.mode === 'best') { $('#hl').style.left = e.s * 1000 / dur * 100 + '%'; $('#hl').style.width = Math.min(S.len * 1000, dur - e.s * 1000) / dur * 100 + '%'; }
  else $('#hl').style.width = '0';
  $('#tcur').textContent = fmt(p); $('#tdur').textContent = fmt(dur);
}
function info() {
  const t = S.cur;
  $('#now').textContent = t ? t.name + ' · ' + t.artist : 'Nothing playing';
  const e = t && S.est[t.uri];
  $('#hookinfo').textContent = !t ? 'Search for a song and press play.' : (e ? 'Best part starts at ' + fmt(e.s * 1000) + (e.src === 'mine' ? ' (set by you)' : ' (rough guess)') : '');
}
function row(t, inList) {
  const on = S.cur && S.cur.uri === t.uri, playing = on && P.playing;
  const opts = '<option value="">Add to playlist</option>' + S.lists.map(l => '<option value="' + esc(l.id) + '">' + esc(l.name) + '</option>').join('');
  return '<div class="row' + (on ? ' on' : '') + '"><button class="pbtn" data-p="' + esc(t.uri) + '" aria-label="' + (playing ? 'Pause ' : 'Play ') + esc(t.name) + '">' + (playing ? '❚❚' : '▶') + '</button>' +
    '<div><div class="name">' + esc(t.name) + '</div><div class="meta">' + esc(t.artist) + (t.dur ? ' · ' + fmt(t.dur) : '') + '</div></div>' +
    '<div class="acts">' + (inList ? '<button class="small" data-rm="' + esc(t.uri) + '">Remove</button>'
      : (S.lists.length ? '<select data-add="' + esc(t.uri) + '" aria-label="Add ' + esc(t.name) + ' to playlist">' + opts + '</select>' : '<span class="meta">Create a playlist to add</span>')) + '</div></div>';
}
function render() {
  $('#tabs').innerHTML = '<button class="tab" data-l="results" aria-pressed="' + (S.list === 'results') + '">Search results</button>' +
    S.lists.map(l => '<button class="tab" data-l="' + esc(l.id) + '" aria-pressed="' + (S.list === l.id) + '">' + esc(l.name) + ' (' + l.items.length + ')</button>').join('');
  const pl = S.lists.find(l => l.id === S.list); let h = '';
  if (pl) {
    h += '<div class="meta" style="margin-bottom:6px"><button class="small" data-push="' + esc(pl.id) + '">Save to Spotify</button><button class="small" data-delpl="' + esc(pl.id) + '">Delete playlist</button></div>';
    h += pl.items.length ? pl.items.map(t => row(t, true)).join('') : '<div class="empty">This playlist is empty. Search for songs and use “Add to playlist”.</div>';
  } else h = S.results.length ? S.results.map(t => row(t, false)).join('') : '<div class="empty">Search for a song above.</div>';
  $('#list').innerHTML = h;
  $('#msg').textContent = S.msg;
  info(); paint(curPos());
}
function findTrack(uri) {
  const pl = S.lists.find(l => l.id === S.list), src = pl ? pl.items : S.results;
  return { t: src.find(x => x.uri === uri), q: src };
}

/* ---------- Screens and events ---------- */
function showScreen() {
  const cid = clientId(), tok = LS.get('hook.tok', null);
  $('#setup').hidden = !!cid;
  $('#login').hidden = !cid || !!(tok && tok.refresh);
  $('#app').hidden = !(cid && tok && tok.refresh);
  $('#signout').hidden = !(tok && tok.refresh);
  $('#redirect').textContent = REDIRECT;
}
document.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.p) {
    const { t, q } = findTrack(b.dataset.p); if (!t) return;
    if (S.cur && S.cur.uri === t.uri && (P.playing || P.pos > 0)) togglePause(); else playTrack(t, q);
  } else if (b.dataset.l) { S.list = b.dataset.l; render(); }
  else if (b.dataset.delpl) { S.lists = S.lists.filter(l => l.id !== b.dataset.delpl); S.list = 'results'; persist(); render(); }
  else if (b.dataset.rm) { const pl = S.lists.find(l => l.id === S.list); if (pl) { pl.items = pl.items.filter(i => i.uri !== b.dataset.rm); persist(); render(); } }
  else if (b.dataset.push) { const pl = S.lists.find(l => l.id === b.dataset.push); if (pl) pushList(pl); }
  else if (b.dataset.len) {
    S.len = +b.dataset.len; document.querySelectorAll('[data-len]').forEach(x => x.setAttribute('aria-pressed', x === b));
    if (S.cur && P.playing && S.mode === 'best') P.end = endFor(S.cur, estFor(S.cur).s * 1000);
    render();
  }
});
document.addEventListener('change', e => {
  const s = e.target;
  if (s.dataset && s.dataset.add && s.value) {
    const t = S.results.find(x => x.uri === s.dataset.add), pl = S.lists.find(l => l.id === s.value);
    if (t && pl && !pl.items.some(i => i.uri === t.uri)) { pl.items.push(t); persist(); setMsg('Added to “' + pl.name + '”.'); }
    render();
  }
});
$('#bar').addEventListener('click', e => {
  const t = S.cur; if (!t || !P.playing) return;
  const r = e.currentTarget.getBoundingClientRect(); let ms = (e.clientX - r.left) / r.width * t.dur;
  if (S.mode === 'best') { const s = estFor(t).s * 1000; ms = Math.min(Math.max(ms, s), s + S.len * 1000 - 500); }
  seekTo(ms);
});
$('#sform').addEventListener('submit', e => { e.preventDefault(); const q = $('#q').value.trim(); if (q) search(q); });
$('#pp').onclick = togglePause;
$('#next').onclick = () => step(1);
$('#prev').onclick = () => step(-1);
$('#earlier').onclick = () => nudge(-5);
$('#later').onclick = () => nudge(5);
$('#mark').onclick = markHere;
$('#mBest').onclick = () => setMode('best');
$('#mFull').onclick = () => setMode('full');
function makeList() {
  const n = $('#plname').value.trim(); if (!n) return;
  const l = { id: 'p' + Date.now(), name: n, items: [] }; S.lists.push(l); S.list = l.id; $('#plname').value = ''; persist(); render();
}
$('#plmake').onclick = makeList;
$('#plname').addEventListener('keydown', e => { if (e.key === 'Enter') makeList(); });
$('#cform').addEventListener('submit', e => {
  e.preventDefault(); const v = $('#cid').value.trim();
  if (!/^[a-f0-9]{32}$/i.test(v)) { setMsg('A Spotify Client ID is 32 letters and numbers. Copy it again from your app’s Settings.'); return; }
  LS.set('hook.client', v); setMsg(''); showScreen();
});
$('#copy').onclick = async () => { try { await navigator.clipboard.writeText(REDIRECT); $('#copy').textContent = 'Copied'; setTimeout(() => $('#copy').textContent = 'Copy', 1500); } catch (e) { setMsg('Select the address and copy it by hand.'); } };
$('#signin').onclick = signIn;
$('#changeid').onclick = () => { LS.del('hook.client'); LS.del('hook.tok'); showScreen(); };
$('#signout').onclick = () => { LS.del('hook.tok'); P.playing = false; setMsg(''); showScreen(); };

(async () => {
  await handleCallback();
  showScreen(); render();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
