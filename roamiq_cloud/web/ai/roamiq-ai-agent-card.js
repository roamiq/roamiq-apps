// ROAMiQ AI chat card: streams answers from the Hub's agent loop.
// Rules: the UI never waits on anything but the reply stream, Send is never
// disabled, text is selectable, and approvals are one tap.
const STREAM = 'application/x-roamiq-stream';
const KEY = 'roamiq-ai-agent:conversation';
const PRACTICE = 'roamiq-ai-agent:practice';
const OFFLINE = 'Couldn\'t reach ROAMiQ AI. Check your connection and try again.';
const RETRYING = 'Couldn\'t reach your hub, retrying…';
const NOT_SENT = 'Not sent, tap to resend';
const RETRIES = 5;   // quiet reconnect tries (2, 4, 8, 16, 30 s apart) before the chat says it's offline
const SEE_ASK = 'Allow ROAMiQ AI to see your screen? It checks its work on this page only.';

function uuid() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID().replace(/-/g, '');
  // Plain-HTTP HA is not a secure context; getRandomValues still works.
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function load(key) { try { return localStorage.getItem(key); } catch { return null; } }
// A request the browser dropped rather than one the hub answered: the phone app went to the background
// (iOS kills its open requests), the tab slept, Wi-Fi blinked, or the chat let go of a stream itself.
// Each browser words it differently: WebKit "Load failed" / "The network connection was lost.", Chrome
// "Failed to fetch", Firefox "NetworkError when attempting…", any of them AbortError. The app's
// connection rejects with a bare code while it reconnects. None of this is ever shown: the hub keeps
// the reply and the chat reconnects. Only what the hub itself said (`hub`) is a real message.
// What the network throws is tagged where it happens (`net()`: the fetch and each read of a reply), so a
// TypeError from the card's own code is shown once instead of looping the reconnect against the hub.
const BROWSER_DROP = /^(load failed|failed to fetch|network ?error|the network connection was lost\.?|networkerror when attempting to fetch resource\.?|the internet connection appears to be offline\.?|cancell?ed)$/i;
export function dropped(e) {
  if (!e || typeof e !== 'object') return true;
  if (e.hub || e.offline) return false;
  if (e.dropped || e.name === 'AbortError' || e.name === 'NetworkError') return true;
  const message = String(e.message || '');
  // An untagged TypeError/RangeError/… is a bug unless it is word for word a browser's "the request went away".
  if (e instanceof Error && e.name !== 'Error') return BROWSER_DROP.test(message.trim());
  return /load failed|failed to fetch|network|connection|cancel|abort|timed? ?out|offline|fetch|body|stream/i.test(message);
}
// Marks whatever a network step rejects with as dropped (see dropped()).
export function net(promise) {
  return promise.catch((e) => {
    if (e && typeof e === 'object') { try { e.dropped = true; return Promise.reject(e); } catch { /* frozen */ } }
    return Promise.reject(Object.assign(new Error(String(e?.message ?? e ?? 'dropped')), { dropped: true }));
  });
}
// Words for the owner: the hub's own message, or the fallback for anything the browser threw.
export function said(e, fallback) { return !dropped(e) && e?.message ? e.message : fallback; }
// Did the hub get this message? By the card's own id when the hub lists them (a repeated "yes" or a photo with no
// words is still told apart); an older hub without ids: by the last thing the owner said.
export function arrived(data, sent) {
  if (Array.isArray(data?.client_ids)) return !!sent.clientId && data.client_ids.includes(sent.clientId);
  const users = (data?.messages || []).filter((m) => m.role === 'user');
  return !!sent.text && users[users.length - 1]?.text === sent.text;
}
// "Today 3:12 PM", "Yesterday", "Nov 14" for a chat's last activity (seconds since 1970).
function when(seconds) {
  if (!seconds) return '';
  const d = new Date(seconds * 1000), now = new Date();
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86400000);
  if (days === 0) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
// A JPEG copy of a photo small enough for the AI to look at (long side ≤ 1568 px, under ~380 KB).
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = url; });
    let side = 1568;
    for (let quality = 0.85; ; quality -= 0.15, side = Math.round(side * 0.8)) {
      const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(img.naturalWidth * scale)), height: Math.max(1, Math.round(img.naturalHeight * scale)) });
      const ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((ok) => canvas.toBlob(ok, 'image/jpeg', Math.max(0.4, quality)));
      if (blob && (blob.size <= 380 * 1024 || side < 400)) return blob;   // two fit the hub's 800 KB per-request photo budget
    }
  } finally { URL.revokeObjectURL(url); }
}

// ── "what the AI changed", on the dashboard itself ──
// Cards are found by their config: every card on screen carries the config it was drawn from, so the
// changed card is the one whose config matches the new one exactly.
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
function findCards(configs) {
  const wanted = new Set(configs.map(canon)), found = [];
  const start = document.querySelector('home-assistant');
  if (!start || !wanted.size) return found;
  const stack = [start.shadowRoot || start];
  let seen = 0;
  while (stack.length && seen < 20000) {
    const node = stack.pop(); seen += 1;
    for (const child of node.children || []) {
      const cfg = child.config ?? child._config;
      if (cfg && typeof cfg === 'object' && cfg.type && wanted.has(canon(cfg))) {
        const box = child.getBoundingClientRect();
        if (box.width && box.height) { found.push(child); continue; }  // the outermost match; skip its insides
      }
      if (child.shadowRoot) stack.push(child.shadowRoot);
      stack.push(child);
    }
  }
  return found;
}
function onDashboard(change) {
  return location.pathname.split('/')[1] === (change.url_path || 'lovelace');
}
// Glows each changed card on screen for a few seconds with the one-line summary of what changed.
function highlightChange(change, tries = 6) {
  if (!change || !onDashboard(change)) return;
  const configs = (change.cards || []).map((c) => c.config).filter(Boolean);
  const cards = findCards(configs);
  if (!cards.length) { if (tries > 0) setTimeout(() => highlightChange(change, tries - 1), 700); return; }
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  cards[0].scrollIntoView?.({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  for (const [i, card] of cards.entries()) {
    const ring = document.createElement('div');
    ring.setAttribute('role', 'status');
    ring.style.cssText = 'position:fixed;z-index:7;pointer-events:none;border:2px solid #00bfff;border-radius:14px;'
      + 'box-shadow:0 0 0 4px rgba(0,191,255,.25),0 0 24px rgba(0,191,255,.55);transition:opacity .6s';
    if (i === 0) {
      const tag = document.createElement('div');
      tag.textContent = `✦ ${change.summary}`;
      tag.style.cssText = 'position:absolute;left:8px;top:-14px;max-width:min(420px,80vw);padding:4px 10px;border-radius:12px;'
        + 'background:#00bfff;color:#00222e;font:600 12px/1.3 Roboto,system-ui,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      ring.appendChild(tag);
    }
    document.body.appendChild(ring);
    const until = Date.now() + 8000;
    const place = () => {
      if (!ring.isConnected) return;
      const r = card.getBoundingClientRect();
      Object.assign(ring.style, { left: `${r.left - 4}px`, top: `${r.top - 4}px`, width: `${r.width + 8}px`, height: `${r.height + 8}px` });
      if (Date.now() < until) requestAnimationFrame(place);
      else { ring.style.opacity = '0'; setTimeout(() => ring.remove(), 700); }
    };
    place();
  }
}
// Go to the dashboard (and view) that changed, then glow the change.
function showChange(change) {
  const view = /^views\/(\d+)/.exec(change.cards?.[0]?.path || '')?.[1];
  const path = `/${change.url_path || 'lovelace'}${view !== undefined ? `/${view}` : ''}`;
  if (location.pathname !== path) {
    history.pushState(null, '', path);
    window.dispatchEvent(new CustomEvent('location-changed', { detail: { replace: false } }));
  }
  setTimeout(() => highlightChange(change), 600);
}

// ── What the owner is looking at (Carlos #22) and what's on it (#20) ──
// The first element matching `selector` anywhere in the app, shadow trees included (bounded).
function findDeep(selector, from = document.querySelector('home-assistant'), limit = 3000) {
  if (!from) return null;
  const queue = [from.shadowRoot || from]; let n = 0;
  while (queue.length && n < limit) {
    const node = queue.shift(); n += 1;
    const hit = node.querySelector?.(selector); if (hit) return hit;
    for (const el of node.querySelectorAll?.('*') || []) if (el.shadowRoot) queue.push(el.shadowRoot);
  }
  return null;
}
function allDeep(selector, from, max = 60) {
  const out = []; if (!from) return out;
  const queue = [from.shadowRoot || from]; let n = 0;
  while (queue.length && n < 4000 && out.length < max) {
    const node = queue.shift(); n += 1;
    for (const el of node.querySelectorAll?.('*') || []) {
      if (el.matches(selector) && out.length < max) out.push(el);
      if (el.shadowRoot) queue.push(el.shadowRoot);
    }
  }
  return out;
}
// "views/1/cards/3": where a card's config sits in the dashboard config (the hub's edit_dashboard paths).
function configPath(config, card) {
  const want = canon(card); let found = null;
  const walk = (node, path) => {
    if (found || !node || typeof node !== 'object') return;
    if (path.length && canon(node) === want) { found = path.join('/'); return; }
    for (const key of ['views', 'sections', 'cards']) {
      if (Array.isArray(node[key])) node[key].forEach((child, i) => walk(child, [...path, key, i]));
    }
  };
  walk(config, []);
  return found;
}
const cardTitle = (cfg, hass) => String(cfg?.name || cfg?.title || cfg?.heading || hass?.states?.[cfg?.entity]?.attributes?.friendly_name
  || (cfg?.type || 'card').replace(/^custom:/, '')).slice(0, 80);
// The last card the owner tapped outside the chat, for "this one" (kept 2 minutes).
let lastTap = null;
if (!window.__roamiqAiTaps) {
  window.__roamiqAiTaps = true;
  document.addEventListener('pointerdown', (e) => {
    const path = e.composedPath();
    if (path.some((el) => el.tagName === 'ROAMIQ-AI-FLOAT' || el.tagName === 'ROAMIQ-AI-AGENT-CARD')) return;
    const card = path.find((el) => el.tagName === 'HUI-CARD' && el.config?.type)
      || path.find((el) => (el.config ?? el._config)?.type && el.getBoundingClientRect?.().width);
    if (card) lastTap = { at: Date.now(), page: location.pathname, config: card.config ?? card._config };
  }, true);
}
const PRIVATE_PAGES = /^\/(config|developer-tools|hassio|map|profile|history|logbook|media-browser)(\/|$)/;
function screenInfo(hass) {
  const parts = location.pathname.split('/').filter(Boolean);
  const key = parts[0] || 'lovelace', panel = hass?.panels?.[key];
  const out = { path: location.pathname, dashboard: String(panel?.title || (key === 'lovelace' ? 'Overview' : key.replace(/[-_]/g, ' '))).slice(0, 80) };
  if (PRIVATE_PAGES.test(location.pathname)) return out;
  const config = findDeep('ha-panel-lovelace')?.lovelace?.config;
  if (Array.isArray(config?.views) && config.views.length) {
    let i = config.views.findIndex((v) => v.path && v.path === parts[1]);
    if (i < 0) i = /^\d+$/.test(parts[1] || '') ? Number(parts[1]) : 0;
    const view = config.views[i];
    if (view) { out.view = String(view.title || view.path || '').slice(0, 80); out.view_index = i; }
  }
  if (lastTap && Date.now() - lastTap.at < 2 * 60 * 1000 && lastTap.page === location.pathname) {
    const at = config ? configPath(config, lastTap.config) : null;
    out.tapped = { title: cardTitle(lastTap.config, hass), type: String(lastTap.config.type || '').slice(0, 60), ...(at ? { path: at } : {}) };
  }
  return out;
}
const SECRET = /(?:bearer\s+\S+|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|(?:password|token|secret|api.?key)\s*[:=]\s*\S+)/gi;
const redact = (value) => String(value ?? '').replace(SECRET, '[private]').replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]');
// Visible text inside a card, shadow trees included (inputs, scripts and media skipped), redacted.
function deepText(root, limit = 300) {
  const out = []; let size = 0;
  const walk = (node) => {
    if (size >= limit) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const t = redact(node.textContent).replace(/\s+/g, ' ').trim();
      if (t) { out.push(t); size += t.length + 1; }
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.matches('input,textarea,select,script,style,iframe,video,canvas,img,[aria-hidden="true"]')) return;
      const s = getComputedStyle(node);
      if (s.display === 'none' || s.visibility === 'hidden') return;
    }
    if (node.shadowRoot) walk(node.shadowRoot);
    if (node.tagName === 'SLOT') { for (const c of node.assignedNodes({ flatten: true })) walk(c); return; }
    for (const c of node.childNodes || []) walk(c);
  };
  walk(root);
  return out.join(' ').slice(0, limit);
}
// The first background image drawn in a card (its own surface or a layer just inside it) and whether it loaded.
async function cardBackground(card) {
  const layers = [card, ...allDeep('ha-card, ha-card > *, .card, .bg, [style*="background"]', card, 12)];
  for (const el of layers) {
    const m = /url\(["']?([^"')]+)["']?\)/.exec(getComputedStyle(el).backgroundImage || '');
    if (!m) continue;
    const loaded = await new Promise((ok) => {
      const img = new Image(); const t = setTimeout(() => ok(null), 1500);
      img.onload = () => { clearTimeout(t); ok(img.naturalWidth > 0); }; img.onerror = () => { clearTimeout(t); ok(false); };
      img.src = m[1];
    });
    return { url: m[1].startsWith('data:') ? '(inline image)' : m[1].slice(0, 300), loaded };
  }
  return null;
}
// look_at_screen: a structured read of every card on the dashboard view the chat is open on. Settings as
// rendered, not a picture (html2canvas can't see inside shadow DOM, where every card lives: SCRUM-684).
async function readScreen(hass) {
  if (PRIVATE_PAGES.test(location.pathname)) throw new Error('This screen stays private (settings, maps and history are never read).');
  const panel = findDeep('ha-panel-lovelace');
  if (!panel) throw new Error('This screen isn\'t a dashboard.');
  const config = panel.lovelace?.config;
  const vw = innerWidth, vh = innerHeight;
  const cards = [];
  for (const el of allDeep('hui-card', panel, 40)) {
    const cfg = el.config; if (!cfg?.type) continue;
    const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue;
    const type = String(cfg.type);
    const media = /camera|picture-glance|map|iframe|webpage|media/i.test(type);
    const surface = findDeep('ha-card', el, 200) || el;
    const style = getComputedStyle(surface);
    const row = { path: config ? configPath(config, cfg) : null, type, title: cardTitle(cfg, hass),
      box: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      on_screen: r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw,
      error: !!findDeep('hui-error-card', el, 200) || type === 'error',
      font: style.fontFamily.slice(0, 120), text_color: style.color, background_color: style.backgroundColor };
    if (media) row.text = '(camera or map: hidden)';
    else { row.text = deepText(el); row.background = cardBackground(el); }   // images load in parallel
    cards.push(row);
  }
  for (const row of cards) if (row.background) row.background = await row.background;
  return { page: location.pathname, view: screenInfo(hass).view || null, cards };
}

function save(key, value) { try { value ? localStorage.setItem(key, value) : localStorage.removeItem(key); } catch { /* private mode */ } }

class RoamiqAiAgentCard extends HTMLElement {
  setConfig(config) { this.config = config || {}; }
  getCardSize() { return 8; }
  set hass(hass) {
    this._hass = hass;
    if (!this._built) {
      this._built = true; this.build();
      // In the console's chat window, typing must land here, not in HA's global shortcuts.
      if (this.embedded && !this.floating) requestAnimationFrame(() => this.input.focus());
      this.restore().then(() => this.askSeed());
      // Attaching saves a file on the hub: an administrator account's (the hub refuses anyone else).
      agentLevel(hass).then(() => { const clip = this.shadowRoot?.querySelector('.attach'); if (clip) clip.style.display = agentAdmin ? '' : 'none'; });
    }
  }
  // Hosted in the ROAMiQ AI console's chat window: `seed` is a question to ask on open, `embedded` adds Close.
  set seed(text) { this._seed = text || ''; if (this._built) this.askSeed(); }
  askSeed() {
    const text = this._seed; this._seed = '';
    if (text && this.input) { this.input.value = text; this.send(); }
  }

  build() {
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { display:block; }
        :host * { user-select:text; -webkit-user-select:text; box-sizing:border-box; }
        button { user-select:none; -webkit-user-select:none; cursor:pointer; font:inherit; }
        ha-card { display:flex; flex-direction:column; height:${this.config?.height || '70vh'}; overflow:hidden; }
        .top { display:flex; align-items:center; gap:8px; padding:12px 16px 4px; }
        .title { font-weight:600; flex:1; }
        .new { background:none; border:1px solid var(--divider-color); color:var(--primary-text-color); border-radius:16px; padding:4px 12px; }
        .log { flex:1; overflow-y:auto; padding:8px 16px; display:flex; flex-direction:column; gap:8px; }
        .msg { max-width:88%; padding:8px 12px; border-radius:14px; line-height:1.4; white-space:pre-wrap; word-wrap:break-word; }
        .user { align-self:flex-end; background:var(--primary-color); color:var(--text-primary-color, #fff); }
        .assistant { align-self:flex-start; background:var(--secondary-background-color); color:var(--primary-text-color); }
        .tool { align-self:flex-start; font-size:12px; color:var(--secondary-text-color); padding:0 4px; }
        .tool.error, .tool.blocked { color:var(--error-color); }
        ha-card { position:relative; }
        .msg a { color:inherit; text-decoration:underline; word-break:break-all; cursor:pointer; }
        .sheet { position:absolute; inset:0; z-index:5; display:flex; flex-direction:column; background:var(--card-background-color); }
        .sheet[hidden] { display:none; }
        .sheet .bar { display:flex; align-items:center; gap:8px; padding:8px 12px; border-bottom:1px solid var(--divider-color); }
        .sheet .host { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--secondary-text-color); font-size:13px; }
        .sheet .ext { color:var(--primary-color); font-size:13px; }
        .sheet .x { border:none; border-radius:16px; padding:4px 14px; background:var(--primary-color); color:var(--text-primary-color, #fff); }
        .sheet iframe { flex:1; border:0; width:100%; background:#fff; }
        .cams { align-self:stretch; display:grid; grid-template-columns:repeat(auto-fill, minmax(220px, 1fr)); gap:8px; }
        .cam { position:relative; border-radius:10px; overflow:hidden; background:var(--secondary-background-color); cursor:pointer; aspect-ratio:16/9; }
        .cam img { width:100%; height:100%; object-fit:cover; display:block; }
        .cam span { position:absolute; left:6px; bottom:6px; font-size:12px; padding:2px 8px; border-radius:10px; background:rgba(0,0,0,.6); color:#fff; }
        .steps { align-self:flex-start; font-size:12px; color:var(--secondary-text-color); }
        .steps summary { cursor:pointer; user-select:none; -webkit-user-select:none; padding:0 4px; list-style:none; }
        .steps summary::-webkit-details-marker { display:none; }
        .steps[open] summary { margin-bottom:2px; }
        .steps .list { padding-left:12px; display:flex; flex-direction:column; gap:2px; }
        .err { align-self:flex-start; color:var(--error-color); font-size:14px; }
        .approval { align-self:flex-start; border:1px solid var(--divider-color); border-radius:12px; padding:8px 12px; display:flex; flex-direction:column; gap:6px; }
        .approval .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
        .approval button { border:none; border-radius:14px; padding:4px 12px; }
        .yes { background:var(--primary-color); color:var(--text-primary-color, #fff); }
        .no { background:var(--secondary-background-color); color:var(--primary-text-color); }
        .fb { align-self:flex-start; display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-height:22px; margin-top:-4px; padding:0 4px; font-size:12px; color:var(--secondary-text-color); }
        .fb .down { background:none; border:none; padding:0 4px; font-size:13px; line-height:1; opacity:.4; filter:grayscale(1); }
        .fb .down:hover, .fb .down:focus-visible { opacity:.85; }
        .fb input { width:min(260px, 60vw); padding:3px 10px; border-radius:14px; border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color); font:inherit; }
        .fb .act { border:none; border-radius:14px; padding:3px 10px; }
        .dots::after { content:'…'; animation:blink 1s infinite; }
        @keyframes blink { 50% { opacity:.3; } }
        form { display:flex; gap:8px; padding:8px 12px 12px; border-top:1px solid var(--divider-color); }
        .attach { border:none; background:none; color:var(--secondary-text-color); min-width:40px; display:flex; align-items:center; justify-content:center; --mdc-icon-size:22px; }
        .attach:hover, .attach:focus-visible { color:var(--primary-text-color); }
        .files { display:flex; flex-wrap:wrap; gap:6px; padding:8px 12px 0; border-top:1px solid var(--divider-color); }
        .files:empty { display:none; }
        .files:not(:empty) + form { border-top:none; }
        .chip { display:inline-flex; align-items:center; gap:6px; max-width:100%; padding:4px 6px 4px 10px; border-radius:14px; background:var(--secondary-background-color); font-size:13px; color:var(--primary-text-color); }
        .chip span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:200px; }
        .chip.busy span::after { content:' · uploading…'; color:var(--secondary-text-color); }
        .chip.bad { color:var(--error-color); }
        .chip button { border:none; background:none; color:var(--secondary-text-color); padding:0 4px; font-size:14px; line-height:1; }
        .file { align-self:flex-end; font-size:13px; color:var(--secondary-text-color); display:flex; align-items:center; gap:8px; }
        .file img { max-width:160px; max-height:110px; border-radius:10px; display:block; }
        .drop { position:absolute; inset:0; z-index:4; display:flex; align-items:center; justify-content:center; background:rgba(0,191,255,.12); border:2px dashed #00bfff; border-radius:inherit; font-weight:600; color:var(--primary-text-color); pointer-events:none; }
        .drop[hidden] { display:none; }
        .changed { align-self:flex-start; display:flex; flex-wrap:wrap; align-items:center; gap:8px; font-size:13px; padding:6px 10px; border-radius:12px; border:1px solid rgba(0,191,255,.45); background:rgba(0,191,255,.08); color:var(--primary-text-color); }
        .changed button, .prefs .act2 { border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color); border-radius:14px; padding:2px 10px; font-size:12px; }
        textarea { flex:1; resize:none; min-height:44px; max-height:120px; padding:12px 14px; border-radius:12px; border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color); font:inherit; line-height:1.35; overflow-y:auto; scrollbar-width:none; }
        textarea::-webkit-scrollbar { display:none; }
        textarea:focus { outline:none; }
        textarea:focus-visible { outline:2px solid var(--primary-color); outline-offset:0; border-color:transparent; }
        .attach { border-radius:12px; }
        .attach:focus-visible, .send:focus-visible { outline:2px solid var(--primary-color); outline-offset:2px; }
        .send { border:none; border-radius:12px; padding:0 16px; background:var(--primary-color); color:var(--text-primary-color, #fff); }
        .skel { align-self:stretch; display:flex; flex-direction:column; gap:10px; padding:8px 0; }
        .skel i { display:block; height:12px; border-radius:6px; background:var(--ai-s3, var(--secondary-background-color)); animation:breathe 1.6s ease-in-out infinite alternate; }
        .skel i:nth-child(1) { width:90%; } .skel i:nth-child(2) { width:70%; } .skel i:nth-child(3) { width:40%; }
        @keyframes breathe { from { opacity:1; } to { opacity:.45; } }
        @media (prefers-reduced-motion: reduce) { .skel i { animation:none; } }
        .offline { align-self:flex-start; display:flex; flex-direction:column; align-items:flex-start; gap:6px; font-size:14px; color:var(--primary-text-color); }
        .offline span::before { content:''; display:inline-block; width:6px; height:6px; margin:0 8px 2px 0; border-radius:50%; vertical-align:middle; background:var(--ai-warn, var(--warning-color, #ffc533)); }
        form .send, form .attach { align-self:flex-end; height:44px; }
        .offline button, .see button, .unsent button { border:none; border-radius:14px; padding:4px 12px; }
        .unsent { align-self:flex-end; font-size:14px; }
        .see { align-self:flex-start; border:1px solid var(--divider-color); border-radius:12px; padding:8px 12px; display:flex; flex-wrap:wrap; gap:8px; align-items:center; font-size:14px; }
        .prefs .toggle { cursor:pointer; }
        .prefs .toggle input { width:20px; height:20px; accent-color:var(--primary-color); flex:none; }
        .empty { color:var(--secondary-text-color); margin:auto; text-align:center; }
        .practice[aria-pressed="true"] { background:var(--warning-color, #ff9800); border-color:transparent; color:#000; }
        .banner { margin:4px 16px 0; padding:6px 10px; border-radius:10px; font-size:13px; background:rgba(255,152,0,.15); color:var(--primary-text-color); }
        .banner[hidden] { display:none; }
        .gear { background:none; border:none; padding:4px; border-radius:50%; color:var(--secondary-text-color); display:flex; --mdc-icon-size:20px; }
        .gear:hover, .gear:focus-visible { color:var(--primary-text-color); }
        .top.tight { gap:4px; padding:10px 8px 4px 16px; }
        .top.tight .new { padding:4px 10px; font-size:13px; }
        .top.tight .gear { min-width:36px; min-height:36px; justify-content:center; align-items:center; }
        .prefs { position:absolute; inset:0; z-index:6; display:flex; flex-direction:column; background:var(--card-background-color); }
        .prefs[hidden] { display:none; }
        .prefs .bar { display:flex; align-items:center; padding:12px 16px 8px; border-bottom:1px solid var(--divider-color); }
        .prefs .bar b { flex:1; }
        .prefs .done { border:none; border-radius:16px; padding:4px 14px; background:var(--primary-color); color:var(--text-primary-color, #fff); }
        .prefs .body { flex:1; overflow-y:auto; padding:4px 16px 16px; }
        .prefs h3 { font-size:13px; font-weight:600; margin:16px 0 4px; color:var(--secondary-text-color); }
        .prefs .hint { font-size:13px; color:var(--secondary-text-color); margin:2px 0; }
        .prefs .item { display:flex; align-items:center; gap:8px; padding:8px 0; border-bottom:1px solid var(--divider-color); }
        .prefs .item .what { flex:1; min-width:0; overflow-wrap:anywhere; }
        .prefs .item .when { font-size:12px; color:var(--secondary-text-color); white-space:nowrap; }
        .prefs .open { flex:1; min-width:0; text-align:left; background:none; border:none; padding:0; color:var(--primary-text-color); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
        .prefs .rm { background:none; border:1px solid var(--divider-color); border-radius:14px; padding:2px 10px; font-size:12px; color:var(--secondary-text-color); }
        .prefs .erase { margin-top:8px; border:1px solid var(--error-color); color:var(--error-color); background:none; border-radius:16px; padding:6px 14px; }
        .prefs .confirm { display:flex; flex-direction:column; gap:8px; margin-top:8px; }
        .prefs .confirm .row { display:flex; gap:8px; }
        .prefs .confirm .go { border:none; border-radius:16px; padding:6px 14px; background:var(--error-color); color:#fff; }
        .prefs .confirm .cancel { border:none; border-radius:16px; padding:6px 14px; background:var(--secondary-background-color); color:var(--primary-text-color); }
      </style>
      <ha-card>
        <div class="top"><div class="title">${this.config?.title || 'ROAMiQ AI'}</div><button class="new practice" type="button" aria-pressed="false" title="Practice mode: try anything; nothing on the rig changes">Practice</button><button class="new" type="button">New chat</button><button class="gear" type="button" aria-label="Settings" title="Settings"><ha-icon icon="mdi:cog"></ha-icon></button>${this.floating ? '<button class="gear min" type="button" aria-label="Minimize chat" title="Minimize"><ha-icon icon="mdi:chevron-down"></ha-icon></button><button class="gear close" type="button" aria-label="Close chat" title="Close"><ha-icon icon="mdi:close"></ha-icon></button>' : this.embedded ? '<button class="new close" type="button" aria-label="Close">Close</button>' : ''}</div>
        <div class="banner" hidden>Practice mode: ROAMiQ AI shows what it would do, but nothing on the rig changes.</div>
        <div class="log"><div class="empty">Ask your rig anything.</div></div>
        <div class="sheet" hidden><div class="bar"><span class="host"></span><a class="ext" target="_blank" rel="noopener noreferrer">Open in new tab</a><button class="x" type="button">Close</button></div><iframe sandbox="allow-scripts allow-same-origin allow-popups allow-forms" referrerpolicy="no-referrer"></iframe></div>
        <div class="prefs" hidden role="dialog" aria-label="ROAMiQ AI settings"><div class="bar"><b>Settings</b><button class="done" type="button">Done</button></div><div class="body"></div></div>
        <div class="drop" hidden>Drop a photo or PDF</div>
        <div class="files"></div>
        <form><button class="attach" type="button" aria-label="Attach a photo or PDF" title="Attach a photo or PDF"><ha-icon icon="mdi:paperclip"></ha-icon></button><input class="picker" type="file" accept="image/jpeg,image/png,image/gif,image/webp,application/pdf" multiple hidden><textarea rows="1" placeholder="Ask or tell ROAMiQ AI…"></textarea><button class="send" type="submit">Send</button></form>
      </ha-card>`;
    this.log = root.querySelector('.log');
    // Stay at the newest message until the owner scrolls up. A chat restored while the panel is still closed (or
    // not laid out yet) can't scroll then, so it catches up when the log gets its size and when photos load.
    this._pinned = true;
    this.log.addEventListener('scroll', () => {
      if (this.log.clientHeight) this._pinned = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 40;
    }, { passive: true });
    const follow = () => { if (this._pinned) this.log.scrollTop = this.log.scrollHeight; };
    if (window.ResizeObserver) new ResizeObserver(follow).observe(this.log);
    this.log.addEventListener('load', follow, true);
    this.input = root.querySelector('textarea');
    this.sheet = root.querySelector('.sheet');
    this.sheet.querySelector('.x').addEventListener('click', () => this.closePage());
    root.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); this.send(); });
    // Files: the paperclip, dropping onto the chat, or pasting a picture.
    this.files = [];
    this.fileBox = root.querySelector('.files');
    const picker = root.querySelector('.picker');
    root.querySelector('.attach').addEventListener('click', () => picker.click());
    picker.addEventListener('change', () => { [...picker.files].forEach((f) => this.attach(f)); picker.value = ''; });
    const card = root.querySelector('ha-card'), drop = root.querySelector('.drop');
    let depth = 0;
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    card.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth += 1; drop.hidden = false; });
    card.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
    card.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) drop.hidden = true; });
    card.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); depth = 0; drop.hidden = true;
      [...e.dataTransfer.files].forEach((f) => this.attach(f));
    });
    this.input.addEventListener('paste', (e) => {
      const pics = [...(e.clipboardData?.files || [])];
      if (pics.length) { e.preventDefault(); pics.forEach((f) => this.attach(f)); }
    });
    // Keys typed here never reach HA's global shortcuts ("a" = Assist, "c" = command palette).
    this.input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.send(); }
      else if (e.key === 'Escape' && this.floating) this.dispatchEvent(new CustomEvent('minimize-chat', { bubbles: true, composed: true }));
    });
    // The box grows with what's typed, up to 120 px, then scrolls (no scrollbar drawn).
    this.input.addEventListener('input', () => this.fit());
    root.querySelector('.close')?.addEventListener('click', () => this.dispatchEvent(new CustomEvent('close-chat', { bubbles: true, composed: true })));
    root.querySelector('.min')?.addEventListener('click', () => this.dispatchEvent(new CustomEvent('minimize-chat', { bubbles: true, composed: true })));
    if (this.floating) root.querySelector('.top').classList.add('tight');
    root.querySelector('.new:not(.practice)').addEventListener('click', () => this.newChat());
    this.prefs = root.querySelector('.prefs');
    root.querySelector('.gear').addEventListener('click', () => this.openSettings());
    this.prefs.querySelector('.done').addEventListener('click', () => { this.prefs.hidden = true; });
    root.querySelector('.practice').addEventListener('click', () => { this.practice = !this.practice; });
    this.practice = load(PRACTICE) === '1';
  }

  // Practice mode: the Hub simulates every change (nothing physical moves) and says what it would have done.
  // `true`, or { live: ['light'] } to let some domains act for real (used by test runs that restore them).
  get practice() { return this._practice || false; }
  set practice(value) {
    this._practice = value || false;
    save(PRACTICE, value ? '1' : null);
    const button = this.shadowRoot?.querySelector('.practice');
    if (button) { button.setAttribute('aria-pressed', String(!!value)); this.shadowRoot.querySelector('.banner').hidden = !value; }
  }

  // ── Hub access through HA ingress (no secrets in the browser) ──
  async base() {
    if (this._base) return this._base;
    this._addon = await findHubAddon(this._hass);
    await this.session();
    this._base = this._addon.ingress_url.replace(/\/$/, '');
    return this._base;
  }
  async session() {
    if (!this._addon) this._addon = await findHubAddon(this._hass);
    const sid = await openIngressSession(this._hass, this._addon);
    document.cookie = `ingress_session=${sid};path=/api/hassio_ingress/;SameSite=Strict${location.protocol === 'https:' ? ';Secure' : ''}`;
    this._sessionAt = Date.now();
  }
  async fetch(path, init = {}, retried = false) {
    const base = await this.base();
    if (Date.now() - (this._sessionAt || 0) > 10 * 60 * 1000) await this.session();
    const response = await net(fetch(base + path, { credentials: 'same-origin', cache: 'no-store', ...init,
      headers: { 'Content-Type': 'application/json', 'X-RoamIQ-Agent': '1', Accept: STREAM, ...(init.headers || {}) } }));
    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      // Something only an administrator account may do: the hub's plain answer, not a dropped session.
      let refusal = null;
      try { refusal = JSON.parse(raw); } catch { /* not JSON */ }
      if (response.status === 403 && refusal?.error === 'admin_required') {
        throw Object.assign(new Error(refusal.message || 'Only an administrator account can do that.'), { adminOnly: true, hub: true, status: 403 });
      }
      const denied = response.status === 401 || response.status === 403;
      if (denied && !retried) {
        // After a while idle the app has already dropped the ingress session: open a new one and ask once more
        // before showing anything (Carlos #14: the error flashed, then the next try worked).
        this._base = null; this._sessionAt = 0;
        return this.fetch(path, init, true);
      }
      let message = 'ROAMiQ AI couldn\'t answer. Try again?';
      try { message = JSON.parse(raw).message || message; } catch {
        // The hub's own refusals are short plain sentences ("Conversation not found"); never a status code.
        if (!denied && response.status < 500 && raw && raw.length < 160 && !/<|\d{3}:/.test(raw)) message = raw;
      }
      if (denied) { this._base = null; message = OFFLINE; }
      // A bare 502/503/504 (no hub JSON) comes from the ingress proxy (the add-on restarting, ingress not up
      // yet on return): dropped, so the chat retries. Everything else, a 500 included, is the hub's answer.
      const hubJson = !!refusal && typeof refusal === 'object' && (typeof refusal.message === 'string' || typeof refusal.error === 'string');
      const fromHub = !denied && (![502, 503, 504].includes(response.status) || hubJson);
      throw Object.assign(new Error(message), { offline: denied, hub: fromHub, dropped: !denied && !fromHub, status: response.status });
    }
    return response;
  }

  fit() { const box = this.input; box.style.height = 'auto'; box.style.height = `${Math.min(box.scrollHeight + 2, 120)}px`; }

  // ── rendering ──
  // Loading the chat: three soft lines that breathe, never an error while the first try is still out.
  skeleton() {
    this.log.setAttribute('aria-busy', 'true');
    const box = document.createElement('div'); box.className = 'skel'; box.setAttribute('aria-label', 'Loading');
    box.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
    this.log.replaceChildren(box);
  }
  // The hub couldn't be reached even after a fresh session: one calm line and Try again (warn dot, not red).
  offline(retry) {
    this.log.removeAttribute('aria-busy'); this.log.querySelector('.skel')?.remove();
    this.log.querySelectorAll('.offline').forEach((el) => el.remove());
    const row = this.add('offline', '');
    row.setAttribute('role', 'status');
    const again = Object.assign(document.createElement('button'), { type: 'button', className: 'no', textContent: 'Try again' });
    again.addEventListener('click', () => { row.remove(); retry(); });
    row.append(Object.assign(document.createElement('span'), { textContent: OFFLINE }), again);
  }
  // A message the hub never got (no turn started): it stays on screen under the owner's words, marked, with a
  // resend. Never re-read away silently. Survives re-drawing the chat (render() puts it back).
  notSent(sent) {
    this._unsent ||= [];
    if (!this._unsent.includes(sent)) this._unsent.push(sent);
    this.drawUnsent(sent);
  }
  drawUnsent(sent) {
    sent.row?.remove();
    const users = this.log.querySelectorAll('.msg.user');
    if (sent.text && users[users.length - 1]?.textContent !== sent.text) this.add('msg user', sent.text);
    const row = this.add('unsent', '');
    row.setAttribute('role', 'status');
    const again = Object.assign(document.createElement('button'), { type: 'button', className: 'no', textContent: NOT_SENT });
    again.addEventListener('click', () => this.resend(sent));
    row.append(again);
    sent.row = row;
  }
  resend(sent) {
    this._unsent = (this._unsent || []).filter((s) => s !== sent);
    sent.row?.remove(); sent.row = null;
    this._drawn = null;
    this.stream(sent.start, sent);
  }
  // The send's connection went away before the hub said it started a turn: it may or may not have arrived.
  // Ask the hub (once the app is back on screen): there, carry on with the reply; not there, mark it not sent.
  async checkSent(sent) {
    if (document.visibilityState === 'hidden') { this._checkSent = sent; return; }   // wake() calls back
    this._checkSent = null;
    let data = null;
    try { data = await net((await this.fetch(`/api/agent/conversations?id=${encodeURIComponent(sent.cid)}`)).json()); } catch { data = null; }
    if (data && arrived(data, sent)) {
      if (this.cid === sent.cid) { this._recovering = true; this.reconnect(); }
      return;
    }
    if (this.cid === sent.cid) this.notSent(sent);
    if (!this.live) this.emit({ phase: 'idle' });
  }
  // Reconnecting after a dropped reply took more than one try: one calm status line, no button (it keeps trying).
  retrying(on) {
    this.log.querySelectorAll('.retrying').forEach((el) => el.remove());
    if (!on) return;
    const row = this.add('offline retrying', '');
    row.setAttribute('role', 'status');
    row.append(Object.assign(document.createElement('span'), { textContent: RETRYING }));
  }
  add(cls, text, force = false) {
    this.log.querySelector('.empty')?.remove();
    const el = document.createElement('div');
    el.className = cls;
    el.textContent = text || '';
    this.log.appendChild(el);
    if (force) this.log.scrollTop = this.log.scrollHeight; else this.scroll();
    return el;
  }

  // Links open in a window over the chat (dismiss with Close), so a wall screen never leaves the chat.
  // Also tidies light markdown the model slips in: **bold**, "- " bullets, "# " headings, [text](url).
  linkify(el) {
    const lines = el.textContent.split('\n').map((line) => {
      const head = /^\s{0,3}#{1,6}\s+/.test(line);
      line = line.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/^(\s*)[-*]\s+/, '$1• ');
      return { line, head };
    });
    const re = /\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?*])/g;
    const out = [];
    lines.forEach(({ line, head }, i) => {
      if (i) out.push(document.createTextNode('\n'));
      const parts = []; let last = 0, m;
      while ((m = re.exec(line))) {
        parts.push(document.createTextNode(line.slice(last, m.index)));
        if (m[1] !== undefined) { const b = document.createElement('b'); b.textContent = m[1]; parts.push(b); }
        else parts.push(this.link(m[3] || m[4], m[2] || m[4]));
        last = m.index + m[0].length;
      }
      parts.push(document.createTextNode(line.slice(last)));
      if (head) { const b = document.createElement('b'); b.append(...parts); out.push(b); } else out.push(...parts);
    });
    el.replaceChildren(...out);
  }

  link(url, label) {
    const a = document.createElement('a'); a.textContent = label; a.href = url;
    a.addEventListener('click', (e) => { e.preventDefault(); this.openPage(url); });
    return a;
  }
  // A link opens in a new browser tab, so an article never covers the chat (in the side panel it took the whole
  // panel). Where no tab can open (a wall screen's kiosk app, a blocked popup) it shows in the window over the chat.
  openPage(url) {
    let u; try { u = new URL(url); } catch { return; }
    if (!/^https?:$/.test(u.protocol)) return;
    // roamiq.com ".md" sources read better as the article page.
    if (/(^|\.)roamiq\.com$/.test(u.hostname) && u.pathname.endsWith('.md')) u.pathname = u.pathname.slice(0, -3);
    let tab = null;
    try { tab = window.open(u.href, '_blank'); } catch { /* blocked */ }
    if (tab) { try { tab.opener = null; } catch { /* other origin */ } return; }
    this.sheet.querySelector('.host').textContent = u.hostname + u.pathname;
    this.sheet.querySelector('.ext').href = u.href;
    this.sheet.querySelector('iframe').src = u.href;
    this.sheet.hidden = false;
  }
  closePage() { this.sheet.hidden = true; this.sheet.querySelector('iframe').src = 'about:blank'; }

  // What the chat is doing, for a host that shows it while minimized (the floating chat):
  // { phase: 'running', step } | { phase: 'approval', items } | { phase: 'done', answered, preview } | { phase: 'navigated', path }.
  emit(detail) { this.dispatchEvent(new CustomEvent('agent-state', { detail })); }

  // Decide approvals from outside the chat (the floating chat's bubble): same as tapping in the chat.
  decide(decisions, note = 'Decided') {
    const box = this.log.querySelector('.approval');
    if (box) { box.remove(); this.add('tool', note); }
    this.send(decisions);
  }

  // The AI asked to open a screen: switch the app's page once its answer has finished.
  navigate() {
    const path = this.go; this.go = null;
    if (!path || !path.startsWith('/') || path.startsWith('//')) return;
    this.emit({ phase: 'navigated', path });
    history.pushState(null, '', path);
    window.dispatchEvent(new CustomEvent('location-changed', { detail: { replace: false } }));
  }

  // Camera snapshots refresh every few seconds while shown; a tap opens the live view.
  cameras(ids) {
    this.log.querySelector('.empty')?.remove();
    const grid = document.createElement('div'); grid.className = 'cams';
    // Only tiles on screen refresh: a long chat on the panel can hold several camera grids.
    const seen = new Set();
    const watch = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => { for (const e of entries) e.isIntersecting ? seen.add(e.target) : seen.delete(e.target); }) : null;
    for (const id of ids || []) {
      const st = this._hass?.states?.[id]; if (!st) continue;
      const tile = document.createElement('div'); tile.className = 'cam';
      const img = document.createElement('img'); img.alt = st.attributes.friendly_name || id; img.loading = 'lazy';
      const label = document.createElement('span'); label.textContent = st.attributes.friendly_name || id;
      tile.append(img, label);
      tile.addEventListener('click', () => this.dispatchEvent(new CustomEvent('hass-more-info', { detail: { entityId: id }, bubbles: true, composed: true })));
      grid.appendChild(tile);
      const refresh = () => { const pic = this._hass?.states?.[id]?.attributes?.entity_picture; if (pic) img.src = pic + (pic.includes('?') ? '&' : '?') + 't=' + Date.now(); };
      refresh();
      watch?.observe(tile);
      const timer = setInterval(() => {
        if (!grid.isConnected) { watch?.disconnect(); return clearInterval(timer); }
        if (document.visibilityState === 'visible' && (!watch || seen.has(tile))) refresh();
      }, 4000);
    }
    if (grid.children.length) { this.log.appendChild(grid); this.scroll(); }
  }

  // Steps the AI took fold into one tappable line ("✓ 4 steps"); while it works, that line says what it's
  // doing in plain words. The list opens on tap; the same step repeated shows once with "×N".
  step(row, status, label, note) {
    let group = this.log.lastElementChild;
    if (!row && !group?.classList.contains('steps')) {
      this.log.querySelector('.empty')?.remove();
      group = document.createElement('details');
      group.className = 'steps';
      group.append(document.createElement('summary'), Object.assign(document.createElement('div'), { className: 'list' }));
      this.log.appendChild(group);
    }
    if (row && !row.isConnected) return row;  // already folded into an earlier identical step
    group = row ? row.closest('details') : group;
    row = row || group.querySelector('.list').appendChild(document.createElement('div'));
    row.className = `tool ${status}`;
    row.dataset.label = label;
    row.dataset.note = note || '';
    const prev = row.previousElementSibling;
    if (status !== 'running' && prev && prev.dataset.label === label && prev.classList.contains(status) && prev.dataset.note === row.dataset.note) {
      prev.dataset.count = String(Number(prev.dataset.count || 1) + 1);
      row.remove();
      row = prev;
    }
    const count = Number(row.dataset.count || 1);
    row.textContent = (status === 'running' ? '… ' : status === 'done' ? '✓ ' : status === 'blocked' ? '⊘ ' : '✗ ') + label
      + (count > 1 ? ` ×${count}` : '') + (note ? ` (${note})` : '');
    const rows = [...group.querySelectorAll('.list > div')];
    const total = (list) => list.reduce((n, r) => n + Number(r.dataset.count || 1), 0);
    const now = rows.filter((r) => r.classList.contains('running'));
    const failed = total(rows.filter((r) => r.classList.contains('error') || r.classList.contains('blocked')));
    const steps = total(rows);
    group.querySelector('summary').textContent = now.length ? `… ${now[now.length - 1].dataset.label}`
      : `✓ ${steps} step${steps === 1 ? '' : 's'}${failed ? ` · ${failed} didn't work` : ''}`;
    this.scroll();
    return row;
  }

  // The turn is over: no step can still be running, even if its last update got lost.
  settle() {
    for (const row of this.log.querySelectorAll('.steps .list > div.running')) {
      this.step(row, 'done', row.dataset.label, row.dataset.note);
    }
  }

  // The hub keeps every reply. Coming back to the app (iOS app switch, sleeping tab, back/forward cache)
  // or HA re-creating the card re-reads the conversation so no answer is ever missing.
  connectedCallback() {
    if (!this._onWake) {
      this._onWake = (e) => this.wake(e);
      document.addEventListener('visibilitychange', this._onWake);
      addEventListener('pageshow', this._onWake);
      addEventListener('location-changed', this._onWake);
    }
    if (this._built && !this.live) this.resync();
  }
  disconnectedCallback() {
    if (this._onWake) {
      document.removeEventListener('visibilitychange', this._onWake);
      removeEventListener('pageshow', this._onWake);
      removeEventListener('location-changed', this._onWake);
      this._onWake = null;
    }
  }
  wake(e) {
    if (document.visibilityState === 'hidden') { this._hiddenAt ||= Date.now(); return; }
    // Moving between screens isn't coming back: it only nudges a reply that's reconnecting or stuck.
    if (e?.type === 'location-changed' && !this.live && !this._recovering) return;
    const away = this._hiddenAt ? Date.now() - this._hiddenAt : 0;
    this._hiddenAt = 0;
    if (this._checkSent) { this.checkSent(this._checkSent); return; }
    if (this.live) {
      // A reply stream that sat in the background may be dead without saying so (iOS freezes the app and
      // its sockets), or has gone quiet past the hub's 15 s keep-alive: let go of it and re-attach to the turn.
      if (away > 3000 || Date.now() - (this._heard || Date.now()) > 40000) this.drop();
      return;
    }
    if (this._recovering) this.reconnect();
    else if (Date.now() - (this._syncedAt || 0) > 15000) this.resync();
  }
  // Let go of every open reply stream; each one ends as dropped and the chat reconnects (the hub keeps the turn).
  drop() { for (const c of this._streams || []) c.abort(); }
  // After a dropped reply: re-read the conversation, which re-attaches to the turn if it is still running,
  // or shows the finished answer. Waits while the app is in the background (wake() calls back), retries
  // quietly with backoff, says "retrying" only after a try has really failed, and gives up to the
  // offline line (with Try again) after RETRIES.
  async reconnect(attempt = 0) {
    clearTimeout(this._retry); this._retry = null;
    if (!this._recovering || !this.cid) { this._recovering = false; return; }
    if (document.visibilityState === 'hidden') return;
    const result = await this.resync();
    if (result === 'busy') return;   // a resync already in flight finishes the job
    if (result === 'ok' || this.live) { this.retrying(false); return; }
    if (attempt + 1 >= RETRIES) {
      this.retrying(false);
      this.offline(() => { this._recovering = true; this.reconnect(); });
      if (!this.live) this.emit({ phase: 'idle' });
      return;
    }
    this.retrying(true);
    this._retry = setTimeout(() => this.reconnect(attempt + 1), Math.min(30000, 2000 * 2 ** attempt));
  }
  // 'ok' (drawn, or the hub answered: e.g. that chat is gone), 'failed' (couldn't reach the hub), 'busy'.
  async resync() {
    if (!this.cid) return 'ok';
    if (this._resyncing) return 'busy';
    this._resyncing = true;
    try {
      const data = await net((await this.fetch(`/api/agent/conversations?id=${encodeURIComponent(this.cid)}`)).json());
      if (this.live) return 'ok';  // a reply started streaming meanwhile; it renders itself
      const recovered = this._recovering; this._recovering = false;
      // Nothing new since the screen was drawn: keep it (no rebuilt log, no camera grids restarting).
      if (!data.running_turn && JSON.stringify(data) === this._drawn) { this._syncedAt = Date.now(); this.log.querySelectorAll('.offline').forEach((el) => el.remove()); }
      else this.render(data);
      if (recovered && !data.running_turn && !data.approval?.length) {
        // The reply finished while the app was away: the floating bubble stops "working" and shows it.
        const last = data.messages?.[data.messages.length - 1];
        const answered = last?.role === 'assistant';
        this.emit({ phase: 'done', answered, preview: answered ? last.text || '' : '' });
      }
      return 'ok';
    } catch (e) {
      // Keep what's on screen. A dropped request tries again; the hub saying no (that chat is gone) doesn't.
      const again = dropped(e) || !!e?.offline;
      if (!again && this._recovering) { this._recovering = false; if (!this.live) this.emit({ phase: 'idle' }); }
      return again ? 'failed' : 'ok';
    } finally { this._resyncing = false; }
  }
  render(data) {
    this._drawn = JSON.stringify(data);
    this.log.removeAttribute('aria-busy');
    this.log.replaceChildren();
    for (const m of data.messages || []) {
      if (m.role === 'tool') this.step(null, m.status || 'done', m.text);
      else if (m.role === 'cameras') this.cameras(m.entity_ids);
      else if (m.role === 'file') this.fileRow(m.name, m.kind, m.kind === 'photo' ? m.url : null);
      else { const el = this.add(`msg ${m.role}`, m.text); if (m.role === 'assistant') this.linkify(el); }
    }
    if (!data.messages?.length) this.log.innerHTML = '<div class="empty">Ask your rig anything.</div>';
    if (data.approval?.length) { this.approval(data.approval); this.emit({ phase: 'approval', items: data.approval }); }
    else if (!data.running_turn && data.messages?.[data.messages.length - 1]?.role === 'assistant') this.feedback();
    // Messages the hub never got stay at the end, marked (unless the hub has them now).
    this._unsent = (this._unsent || []).filter((s) => s.cid !== data.id || !arrived(data, s));
    for (const s of this._unsent) if (s.cid === data.id) this.drawUnsent(s);
    this._pinned = true;
    this.log.scrollTop = this.log.scrollHeight;
    this._syncedAt = Date.now();
    if (data.running_turn) this.watch(data.running_turn);
  }
  scroll() { if (this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 160) this.log.scrollTop = this.log.scrollHeight; }

  async restore(again = false) {
    this.cid = load(KEY);
    if (!this.cid) return;
    if (!again) this.skeleton();
    try {
      this.render(await net((await this.fetch(`/api/agent/conversations?id=${encodeURIComponent(this.cid)}`)).json()));
    } catch (e) {
      if (e?.hub && /not found/i.test(e?.message || '')) { this.cid = null; save(KEY, null); this.newChat(); }
      // The app just came back and its connection isn't up yet: one quiet second try before saying anything.
      else if (dropped(e) && !again) setTimeout(() => this.restore(true), 2000);
      else this.offline(() => this.restore());
    }
  }

  // ── attachments: saved on the Hub (dashboards can use them); photos also get a small copy the AI looks at ──
  attach(file) {
    if (!agentAdmin) return;   // dropped or pasted by an account that can't attach (the paperclip is hidden)
    const ok =/^(image\/(jpeg|png|gif|webp)|application\/pdf)$/.test(file.type);
    const item = { name: file.name || 'photo.jpg', ready: null, info: null };
    const chip = document.createElement('span'); chip.className = 'chip busy';
    const label = Object.assign(document.createElement('span'), { textContent: item.name });
    const rm = Object.assign(document.createElement('button'), { type: 'button', textContent: '✕' });
    rm.setAttribute('aria-label', `Remove ${item.name}`);
    rm.addEventListener('click', () => { this.files = this.files.filter((f) => f !== item); chip.remove(); });
    chip.append(label, rm); this.fileBox.appendChild(chip);
    const fail = (message) => { chip.className = 'chip bad'; label.textContent = `${item.name}: ${message}`; this.files = this.files.filter((f) => f !== item); };
    if (!ok) { fail('only photos and PDFs'); return; }
    if (file.size > 10 * 1024 * 1024) { fail('over 10 MB'); return; }
    this.files.push(item);
    item.ready = (async () => {
      const r = await this.fetch(`/api/agent/upload?name=${encodeURIComponent(item.name)}`, { method: 'POST', body: file, headers: { 'Content-Type': file.type, Accept: 'application/json' } });
      item.info = await r.json();
      if (file.type.startsWith('image/')) {
        const small = await shrink(file).catch(() => null);
        if (small) await this.fetch(`/api/agent/upload?preview=${encodeURIComponent(item.info.file)}`, { method: 'POST', body: small, headers: { 'Content-Type': 'image/jpeg', Accept: 'application/json' } }).catch(() => null);
        item.thumb = URL.createObjectURL(small || file);
      }
      chip.className = 'chip';
    })().catch((e) => fail(said(e, "couldn't upload")));
  }

  async send(approvals) {
    const text = this.input.value.trim();
    const files = approvals ? [] : this.files;
    if (!text && !approvals && !files.length) return;
    if (files.length) {
      // Sent once every file has landed on the Hub (usually already, while the owner typed).
      await Promise.all(files.map((f) => f.ready));
      this.files = []; this.fileBox.replaceChildren();
    }
    const attachments = files.filter((f) => f.info).map((f) => ({ file: f.info.file, name: f.name }));
    if (!text && !approvals && !attachments.length) return;
    if (text || attachments.length) { this.input.value = ''; this.fit(); }
    for (const f of files.filter((x) => x.info)) this.fileRow(f.name, f.info.kind, f.thumb || null);
    if (text) this.add('msg user', text, true);
    this._drawn = null;   // the screen now has more than the last drawn copy
    if (!this.cid) { this.cid = uuid(); save(KEY, this.cid); }
    this.log.querySelectorAll('.approval, .fb, .offline').forEach((el) => el.remove());
    // What the owner is looking at right now ("this card", "here"); only with words, not approval taps.
    let screen = null;
    if (text || attachments.length) { try { screen = screenInfo(this._hass); } catch { /* the page isn't readable */ } }
    // The card's own id for this message: "did it arrive?" asks for it, and a resend reuses it (the hub starts nothing twice).
    const clientId = approvals ? null : uuid();
    const body = JSON.stringify({ conversation_id: this.cid, ...(clientId ? { client_id: clientId } : {}), ...(this.roles ? { rig_roles: this.roles } : {}), practice: this.practice ? { on: true, live: this.practice.live || [] } : { on: false }, ...(text ? { text } : {}), ...(attachments.length ? { attachments } : {}), ...(approvals ? { approvals } : {}), ...(screen ? { screen } : {}) });
    // Runs in the background; a reply already streaming keeps streaming and this one queues after it.
    const start = (signal) => this.fetch('/api/agent/turn', { method: 'POST', body, signal });
    // Words or files the owner typed: if the hub never starts a turn for them, they stay on screen with a resend.
    this.stream(start, approvals ? null : { cid: this.cid, text, start, clientId });
  }
  watch(turnId) { this.stream((signal) => this.fetch(`/api/agent/turn?turn_id=${encodeURIComponent(turnId)}`, { signal })); }

  // look_at_screen: the hub asks this window what's on its screen. With the setting off, the owner is asked
  // first; Allow turns the setting on and looks, in one tap. The read is settings as rendered, not a picture.
  async look(item) {
    const answer = (extra) => this.fetch('/api/agent/look', { method: 'POST', headers: { Accept: 'application/json' }, body: JSON.stringify({ id: item.id, ...extra }) }).catch(() => null);
    // Allow is for this one look; the standing permission is the switch in settings.
    if (item.ask && !(await this.askToSee())) return answer({ declined: true });
    try { await answer({ read: await readScreen(this._hass), ...(item.ask ? { allowed_once: true } : {}) }); } catch (e) { answer({ error: e?.message || 'unreadable' }); }
  }
  askToSee() {
    return new Promise((resolve) => {
      const box = this.add('see', '');
      box.append(Object.assign(document.createElement('span'), { textContent: SEE_ASK }));
      const yes = Object.assign(document.createElement('button'), { type: 'button', className: 'yes', textContent: 'Allow' });
      const no = Object.assign(document.createElement('button'), { type: 'button', className: 'no', textContent: 'Not now' });
      const done = (value) => { clearTimeout(timer); box.remove(); this.add('tool', value ? '✓ Allowed this once' : 'Not now'); resolve(value); };
      // The hub stops waiting after 45 s; the question goes with it.
      const timer = setTimeout(() => { box.remove(); resolve(false); }, 44000);
      yes.addEventListener('click', (e) => { e.stopPropagation(); done(true); });
      no.addEventListener('click', (e) => { e.stopPropagation(); done(false); });
      box.append(yes, no);
      this.emit({ phase: 'running', step: 'Waiting for your OK to see the screen' });
    });
  }

  // `sent` (a message the owner typed): until the hub answers with `turn` (or `queued`), nothing has started;
  // a failure then never re-reads the chat silently, it keeps the message on screen with a resend.
  async stream(start, sent = null) {
    // The chat can let go of this stream (wake(): back from the background); the hub keeps the turn either way.
    let started = !sent;
    let unsure = false;   // the send's connection went away before `turn`: did the hub get it?
    let duplicate = false;
    const ctrl = new AbortController();
    (this._streams ||= new Set()).add(ctrl);
    this._heard = Date.now();
    const request = start(ctrl.signal);
    let bubble = null; let working = this.add('tool dots', 'Working', true);
    let answered = false;   // the turn ended on an answer (not an approval or an error): it can get a thumbs-down
    const tools = {};
    // Text that arrived in one network read goes into the bubble at once, as a new text node: no
    // re-layout of the whole answer per word (the wall panel's WebView feels that on long answers).
    let pending = '';
    const flush = () => { if (pending && bubble) { bubble.append(pending); this.scroll(); } pending = ''; };
    // A finished answer bubble gets clickable links (not while text is still streaming in).
    const done = () => { flush(); working?.remove(); working = null; if (bubble) this.linkify(bubble); bubble = null; };
    let lost = false;
    this.live = (this.live || 0) + 1;
    this.emit({ phase: 'running', step: '' });
    try {
      const response = await request;
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
      for (;;) {
        const { done: end, value } = await net(reader.read()); if (end) break;
        this._heard = Date.now();
        buffer += decoder.decode(value, { stream: true });
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
          if (!line.trim()) continue;
          let item; try { item = JSON.parse(line); } catch { continue; }
          if (item.type === 'turn' || item.type === 'queued') started = true;
          // A resend the hub already had (the first send arrived; its reply didn't): nothing new, show the chat as it is.
          if (item.type === 'duplicate') { started = true; duplicate = true; }
          if (item.type === 'turn' && item.conversation_id && item.conversation_id !== this.cid) { this.cid = item.conversation_id; save(KEY, this.cid); if (sent) sent.cid = this.cid; }
          else if (item.type === 'text') {
            working?.remove(); working = null;
            if (!bubble) bubble = this.add('msg assistant', '');
            pending += item.delta; answered = true;
          } else if (item.type === 'retract') {
            // The hub dropped narration written before a tool step ("Let me check…").
            pending = ''; bubble?.remove(); bubble = null; answered = false;
          } else if (item.type === 'tool') {
            done(); answered = false;
            tools[item.id] = this.step(tools[item.id], item.status, item.label, item.note);
            if (item.status === 'running') this.emit({ phase: 'running', step: item.label });
          } else if (item.type === 'cameras') { done(); this.cameras(item.entity_ids); }
          else if (item.type === 'navigate') { done(); this.go = item.path; }
          else if (item.type === 'look') { done(); this.look(item); }
          else if (item.type === 'changed') { done(); this.changeRow(item.change); this.emit({ phase: 'changed', change: item.change }); }
          else if (item.type === 'approval') { done(); answered = false; this.approval(item.items); this.emit({ phase: 'approval', items: item.items }); }
          else if (item.type === 'error') { done(); answered = false; this.add('err', item.message); }
          else if (item.type === 'next_turn') { done(); this.watch(item.turn_id); return; }
          else if (item.type === 'done') {
            const preview = answered ? [...this.log.querySelectorAll('.msg.assistant')].pop()?.textContent || '' : '';
            done(); this.settle();
            const waiting = !!this.log.querySelector('.approval');
            if (answered && !waiting) this.feedback();
            if (!waiting) this.emit({ phase: 'done', answered, preview });
            this.navigate();
          }
        }
        flush();
      }
      if (!started) unsure = true;   // the reply ended before the hub said it started anything
    } catch (e) {
      // A dropped stream (app in the background, sleeping tab, Wi-Fi blink) loses nothing: the hub
      // finishes the turn and the chat reconnects. Its "Load failed" is never shown; only the hub's own words are.
      if (e?.offline) this.offline(() => this.stream(start, sent));
      else if (!started) {
        // The hub never started a turn for this message. Its own refusal is shown; either way the message stays.
        if (!dropped(e) && e?.message) { this.add('err', e.message); this.notSent(sent); } else unsure = true;
      }
      // A 404 is a reply that finished between the re-read and re-attaching: re-read once more to show it.
      else if (!dropped(e) && e?.message && e.status !== 404) this.add('err', e.message); else lost = true;
    } finally {
      this._streams.delete(ctrl);
      done();
      this.live -= 1;
      if (unsure) this.checkSent(sent);
      else if (duplicate && this.cid === sent?.cid) { this._drawn = null; this.resync(); }
      else if (lost && this.cid) {
        // Re-read the conversation: it re-attaches to the turn if it's still running, or shows the answer.
        // Right away when the chat let go itself (the app is back on screen); otherwise give the network a moment.
        this._base = null; this._recovering = true;
        clearTimeout(this._retry);
        this._retry = setTimeout(() => this.reconnect(), ctrl.signal.aborted ? 0 : 1500);
      } else if (!this.live && !this.log.querySelector('.approval')) {
        // Ended without a 'done' (an error the hub reported): not working any more.
        this.emit({ phase: 'idle' });
      }
    }
  }

  approval(items) {
    const box = this.add('approval', '');
    const decisions = {};
    for (const item of items) {
      const row = document.createElement('div'); row.className = 'row';
      const label = document.createElement('span'); label.textContent = item.label;
      const yes = document.createElement('button'); yes.className = 'yes'; yes.textContent = 'Approve';
      const no = document.createElement('button'); no.className = 'no'; no.textContent = 'Not now';
      const decide = (value) => {
        decisions[item.id] = value; row.replaceChildren(Object.assign(document.createElement('span'), { textContent: `${value ? '✓' : '✗'} ${item.label}` }));
        if (Object.keys(decisions).length === items.length) { box.remove(); this.add('tool', value && items.length === 1 ? `Approved: ${item.label}` : 'Decided'); this.send(decisions); }
      };
      yes.addEventListener('click', () => decide(true)); no.addEventListener('click', () => decide(false));
      row.append(label, yes, no); box.appendChild(row);
    }
  }

  fileRow(name, kind, src) {
    this.log.querySelector('.empty')?.remove();
    const row = document.createElement('div'); row.className = 'file';
    if (src) { const img = Object.assign(document.createElement('img'), { src, alt: name, loading: 'lazy' }); row.appendChild(img); }
    else row.append(`📎 ${name}${kind === 'PDF' ? ' (PDF)' : ''}`);
    this.log.appendChild(row); this.scroll();
  }

  // A dashboard change the AI just made: one line saying what changed, with Show (go there and glow the
  // card) and Undo. The changed card also glows right away when it's on screen.
  changeRow(change) {
    const row = document.createElement('div'); row.className = 'changed';
    row.append(Object.assign(document.createElement('span'), { textContent: `✦ ${change.summary}` }));
    const show = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Show' });
    show.addEventListener('click', () => showChange(change));
    const undo = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Undo' });
    undo.addEventListener('click', () => this.undoChange(change, undo));
    row.append(show, undo);
    this.log.appendChild(row); this.scroll();
    setTimeout(() => highlightChange(change), 1200);  // after the dashboard reloads with the change
  }
  async undoChange(change, button) {
    button.disabled = true;
    try {
      await this.fetch('/api/agent/changes/undo', { method: 'POST', headers: { Accept: 'application/json' }, body: JSON.stringify({ id: change.id }) });
      button.replaceWith(Object.assign(document.createElement('span'), { textContent: 'Undone' }));
    } catch (e) {
      button.disabled = false; button.textContent = 'Undo';
      button.parentElement?.append(Object.assign(document.createElement('span'), { className: 'hint', textContent: said(e, "Couldn't reach your hub. Try Undo again.") }));
    }
  }

  newChat() { this.cid = null; save(KEY, null); this._drawn = null; this.log.innerHTML = '<div class="empty">Ask your rig anything.</div>'; }

  // ── settings (behind the gear): plan, what it remembers, past chats, erase everything ──
  async openSettings() {
    const body = this.prefs.querySelector('.body');
    body.replaceChildren(Object.assign(document.createElement('p'), { className: 'hint', textContent: 'Loading…' }));
    this.prefs.hidden = false;
    const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
    const section = (title) => body.appendChild(el('h3', { textContent: title }));
    const failed = (box) => box.replaceChildren(el('p', { className: 'hint', textContent: 'Couldn\'t load this right now.' }));
    const json = (path, pick) => this.fetch(path, { headers: { Accept: 'application/json' } }).then((r) => r.json()).then(pick).catch(() => null);
    const [level, notes, chats, prefs] = await Promise.all([
      agentLevel(this._hass),
      json('/api/agent/memory', (d) => d.notes || []),
      json('/api/agent/conversations', (d) => d.conversations || []),
      json('/api/agent/settings', (d) => d),
    ]);
    if (this.prefs.hidden) return;
    body.replaceChildren();
    // Not an administrator account: everything here is shown, nothing here changes (the hub refuses it anyway).
    const admin = agentAdmin;

    section('Your plan');
    body.appendChild(el('p', { className: 'hint', textContent: !admin
      ? 'ROAMiQ AI answers your questions. Changes need an administrator account.'
      : level === 'builder'
        ? 'ROAMiQ AI answers questions and makes changes for you.'
        : 'ROAMiQ AI answers questions. Upgrade to have it make changes for you.' }));

    section('Screen');
    if (!prefs) body.appendChild(el('p', { className: 'hint', textContent: 'Couldn\'t load this right now.' }));
    else if (!admin) {
      body.appendChild(el('p', { className: 'hint', textContent: prefs.see_screen
        ? 'ROAMiQ AI can see the page the chat is open on. An administrator account can change this.'
        : 'ROAMiQ AI can\'t see your screen. An administrator account can change this.' }));
    } else {
      const box = el('input', { type: 'checkbox', checked: !!prefs.see_screen });
      box.setAttribute('role', 'switch');
      const words = el('span', { className: 'what' }, 'Let ROAMiQ AI see this screen',
        el('p', { className: 'hint', textContent: 'Only the page the chat is open on. Cameras, maps and settings stay hidden.' }));
      box.addEventListener('change', async () => {
        box.disabled = true;
        try {
          const saved = await (await this.fetch('/api/agent/settings', { method: 'POST', headers: { Accept: 'application/json' }, body: JSON.stringify({ see_screen: box.checked }) })).json();
          box.checked = !!saved.see_screen;
        } catch { box.checked = !box.checked; }
        box.disabled = false;
      });
      body.appendChild(el('label', { className: 'item toggle' }, words, box));
    }

    section('What ROAMiQ AI remembers');
    const memBox = body.appendChild(el('div'));
    const drawNotes = (list) => {
      memBox.replaceChildren();
      // Saved notes are administrator-only (the hub sends none to anyone else).
      if (!admin) { memBox.appendChild(el('p', { className: 'hint', textContent: 'Only an administrator account can see what ROAMiQ AI remembers.' })); return; }
      if (!list.length) memBox.appendChild(el('p', { className: 'hint', textContent: 'Nothing yet. Say "remember…" in a chat and it will keep it here.' }));
      list.forEach((note, i) => {
        const rm = el('button', { type: 'button', className: 'rm', textContent: 'Remove' });
        rm.setAttribute('aria-label', `Remove: ${note}`);
        rm.addEventListener('click', async () => {
          rm.disabled = true;
          try {
            drawNotes((await (await this.fetch(`/api/agent/memory?n=${i + 1}&text=${encodeURIComponent(note)}`, { method: 'DELETE', headers: { Accept: 'application/json' } })).json()).notes || []);
          } catch (e) { rm.disabled = false; rm.textContent = 'Try again'; }
        });
        memBox.appendChild(el('div', { className: 'item' }, el('span', { className: 'what', textContent: note }), rm));
      });
    };
    notes ? drawNotes(notes) : failed(memBox);

    section('Past chats');
    const chatBox = body.appendChild(el('div'));
    const drawChats = (list) => {
      chatBox.replaceChildren();
      if (!list.length) chatBox.appendChild(el('p', { className: 'hint', textContent: 'No chats yet.' }));
      for (const c of list) {
        const open = el('button', { type: 'button', className: 'open', textContent: c.title || 'Untitled chat' });
        open.addEventListener('click', async () => {
          this.prefs.hidden = true;
          this.cid = c.id; save(KEY, c.id); this._drawn = null;
          await this.restore();
        });
        const rm = el('button', { type: 'button', className: 'rm', textContent: 'Delete' });
        rm.setAttribute('aria-label', `Delete chat: ${c.title || 'Untitled chat'}`);
        rm.addEventListener('click', async () => {
          rm.disabled = true;
          try {
            await this.fetch(`/api/agent/conversations?id=${encodeURIComponent(c.id)}`, { method: 'DELETE', headers: { Accept: 'application/json' } });
            if (c.id === this.cid) this.newChat();
            drawChats(list.filter((x) => x.id !== c.id));
          } catch { rm.disabled = false; rm.textContent = 'Try again'; }
        });
        chatBox.appendChild(el('div', { className: 'item' }, open, el('span', { className: 'when', textContent: when(c.updated) }), rm));
      }
    };
    chats ? drawChats(chats) : failed(chatBox);

    section('Recent changes');
    const changeBox = body.appendChild(el('div'));
    const changes = await this.fetch('/api/agent/changes', { headers: { Accept: 'application/json' } }).then((r) => r.json()).then((d) => d.changes || []).catch(() => null);
    if (!changes) failed(changeBox);
    else if (!changes.length) changeBox.appendChild(el('p', { className: 'hint', textContent: 'Dashboard changes ROAMiQ AI makes show here, with Undo.' }));
    else for (const c of changes) {
      const show = el('button', { type: 'button', className: 'rm', textContent: 'Show' });
      show.addEventListener('click', () => { this.prefs.hidden = true; showChange(c); });
      const acts = [show];
      if (c.undone) acts.push(el('span', { className: 'when', textContent: 'Undone' }));
      else if (admin) {
        const undo = el('button', { type: 'button', className: 'rm', textContent: 'Undo' });
        undo.addEventListener('click', () => this.undoChange(c, undo));
        acts.push(undo);
      }
      changeBox.appendChild(el('div', { className: 'item' }, el('span', { className: 'what', textContent: c.summary }), el('span', { className: 'when', textContent: when(c.at) }), ...acts));
    }

    section('Ideas you sent');
    const ideaBox = body.appendChild(el('div'));
    const ideas = await json('/api/agent/suggestions', (d) => d.ideas || []);
    if (!ideas) failed(ideaBox);
    else if (!ideas.length) ideaBox.appendChild(el('p', { className: 'hint', textContent: 'Ideas ROAMiQ AI sends to the ROAMiQ team show here.' }));
    else for (const idea of ideas) {
      ideaBox.appendChild(el('div', { className: 'item' }, el('span', { className: 'what', textContent: idea.title }), el('span', { className: 'when', textContent: when(idea.at) })));
    }

    section('Erase');
    if (!admin) {
      body.appendChild(el('p', { className: 'hint', textContent: 'An administrator account can erase what ROAMiQ AI remembers. You can delete your own chats above.' }));
      return;
    }
    const eraseBox = body.appendChild(el('div'));
    const erase = el('button', { type: 'button', className: 'erase', textContent: 'Erase all memories and chats' });
    erase.addEventListener('click', () => {
      const go = el('button', { type: 'button', className: 'go', textContent: 'Erase' });
      const cancel = el('button', { type: 'button', className: 'cancel', textContent: 'Cancel' });
      eraseBox.replaceChildren(el('div', { className: 'confirm' },
        el('span', { textContent: 'Erase everything ROAMiQ AI remembers and every chat on this Hub? This can\'t be undone.' }),
        el('div', { className: 'row' }, go, cancel)));
      cancel.addEventListener('click', () => eraseBox.replaceChildren(erase));
      go.addEventListener('click', async () => {
        go.disabled = true;
        try {
          await this.fetch('/api/agent/everything', { method: 'DELETE', headers: { Accept: 'application/json' } });
          this.newChat(); drawNotes([]); drawChats([]);
          eraseBox.replaceChildren(el('p', { className: 'hint', textContent: 'Erased.' }));
        } catch { go.disabled = false; go.textContent = 'Try again'; }
      });
    });
    eraseBox.appendChild(erase);
  }

  // A quiet thumbs-down under the last finished answer. The hub sends that turn for review, with the
  // owner's optional "what went wrong" line. Added only once the answer is done, so nothing jumps while streaming.
  feedback() {
    this.log.querySelectorAll('.fb').forEach((el) => el.remove());
    const cid = this.cid; if (!cid) return;
    const box = this.add('fb', '');
    const down = Object.assign(document.createElement('button'), { type: 'button', className: 'down', textContent: '\u{1F44E}', title: 'This answer was wrong' });
    down.setAttribute('aria-label', 'This answer was wrong');
    box.appendChild(down);
    const post = (note) => {
      box.replaceChildren(Object.assign(document.createElement('span'), { textContent: 'Thanks. We\'ll look into it.' }));
      this.fetch('/api/agent/feedback', { method: 'POST', headers: { Accept: 'application/json' }, body: JSON.stringify({ conversation_id: cid, ...(note ? { note } : {}) }) })
        .catch(() => { box.firstChild.textContent = 'Couldn\'t send that right now.'; });
    };
    down.addEventListener('click', () => {
      const input = Object.assign(document.createElement('input'), { type: 'text', maxLength: 1000, placeholder: 'What went wrong? (optional)' });
      input.setAttribute('aria-label', 'What went wrong?');
      const sendNote = Object.assign(document.createElement('button'), { type: 'button', className: 'act yes', textContent: 'Send' });
      const skip = Object.assign(document.createElement('button'), { type: 'button', className: 'act no', textContent: 'Skip' });
      // Keys typed here never reach HA's global shortcuts; Enter sends, Escape skips.
      input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); post(input.value.trim()); } else if (e.key === 'Escape') post('');
      });
      sendNote.addEventListener('click', () => post(input.value.trim()));
      skip.addEventListener('click', () => post(''));
      box.replaceChildren(input, sendNote, skip);
      input.focus();
      this.scroll();
    });
  }
}
if (!customElements.get('roamiq-ai-agent-card')) customElements.define('roamiq-ai-agent-card', RoamiqAiAgentCard);
window.customCards = window.customCards || [];
window.customCards.push({ type: 'roamiq-ai-agent-card', name: 'ROAMiQ AI', description: 'Chat with your rig.' });

// Which entities the console shows for each role ("energy.soc", "climate.interior.entity", …), so the
// AI answers "the battery" or "cabin temperature" with the same sensors the owner sees.
function consoleRoles(config) {
  const roles = {};
  const walk = (value, path) => {
    if (typeof value === 'string') {
      if (/^[a-z_]+\.[a-z0-9_]+$/.test(value) && path) (roles[path] = roles[path] || []).push(value);
    } else if (Array.isArray(value)) value.forEach((v) => walk(v, path));
    else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) if (!['type', 'logo', 'tabs', 'ai'].includes(k)) walk(v, path ? `${path}.${k}` : k);
    }
  };
  walk(config || {}, '');
  return Object.keys(roles).length ? roles : null;
}

// ── Finding the hub's ROAMiQ Cloud add-on and opening an ingress session, for every account ──
// supervisor/api (list add-ons, read one, open a session) is admin-only, so the chat uses the ingress commands
// (supervisor/ingress/info + supervisor/ingress/session), which any account may use on an add-on whose panel isn't
// admin-only. An admin's add-on list still helps find a renamed or local copy; anyone else tries the store copy and
// any ROAMiQ Cloud page they can see. An older app without the ingress commands falls back to the admin path.
const STORE_SLUG = '19057911_roamiq_cloud';
const HUB_SLUG = /(?:^|_)roamiq_cloud$/;
const NOT_SET_UP = 'ROAMiQ AI isn\'t set up on this hub yet.';
const NOT_RUNNING = 'ROAMiQ AI isn\'t running on this hub right now.';
const TWICE = 'ROAMiQ AI is installed twice on this hub. Contact ROAMiQ support.';
const NOT_FOR_ACCOUNT = 'ROAMiQ AI isn\'t available to this account yet. An administrator account can update ROAMiQ Cloud to turn it on.';
export async function findHubAddon(hass) {
  const slugs = [];
  const add = (slug) => { if (typeof slug === 'string' && HUB_SLUG.test(slug) && !slugs.includes(slug)) slugs.push(slug); };
  try {
    const list = await hass.callWS({ type: 'supervisor/api', endpoint: '/addons', method: 'get' });
    for (const a of list?.addons || list?.data?.addons || []) add(a?.slug);
  } catch { /* not an admin account: no list */ }
  add(STORE_SLUG);
  for (const [path, panel] of Object.entries(hass.panels || {})) { add(panel?.config?.addon); add(path); }
  const found = [];
  let denied = false;
  for (const slug of slugs) {
    let info = null, legacy = false;
    try {
      info = await hass.callWS({ type: 'supervisor/ingress/info', slug });
    } catch (e) {
      if (e?.code === 'unknown_command') {
        legacy = true;
        try { const d = await hass.callWS({ type: 'supervisor/api', endpoint: `/addons/${slug}/info`, method: 'get' }); info = d?.data || d; } catch { /* not installed */ }
      } else if (e?.code === 'unauthorized') denied = true;
    }
    if (info && typeof info === 'object') found.push({ slug: info.slug || slug, state: info.state, ingress_url: info.ingress_url, legacy });
  }
  if (!found.length) throw new Error(denied ? NOT_FOR_ACCOUNT : NOT_SET_UP);
  // A hub can carry a stopped copy (e.g. store + local build): use the one that's running.
  const running = found.filter((a) => a.state === 'started');
  if (running.length > 1) throw new Error(TWICE);
  if (!running[0]?.ingress_url) throw new Error(NOT_RUNNING);
  return running[0];
}
export async function openIngressSession(hass, addon) {
  const s = addon.legacy
    ? await hass.callWS({ type: 'supervisor/api', endpoint: '/ingress/session', method: 'post' })
    : await hass.callWS({ type: 'supervisor/ingress/session', slug: addon.slug });
  const sid = s?.session || s?.data?.session;
  if (!sid) throw new Error(OFFLINE);
  return sid;
}

// What the owner's plan includes: 'none' (Connect, no plan, not paired, older hub),
// 'assistant' (Protect: answers) or 'builder' (Genius: answers and changes). Asked of the hub, which
// asks ROAMiQ Cloud; one check per page every 10 minutes.
// Every account can ask; only an administrator account can change things (the hub decides and enforces it, this
// only hides controls that would be refused). An older hub that doesn't say served only admins.
let agentAdmin = true;
export const isAgentAdmin = () => agentAdmin;
let levelCheck = null;
export function agentLevel(hass) {
  if (!hass?.callWS) return Promise.resolve('none');
  if (levelCheck && Date.now() - levelCheck.at < 10 * 60 * 1000) return levelCheck.promise;
  const probe = Object.create(RoamiqAiAgentCard.prototype);
  probe._hass = hass;
  const promise = probe.fetch('/api/agent/status').then((r) => r.json())
    .then((d) => { agentAdmin = d?.admin !== false; return d?.ai === 'assistant' || d?.ai === 'builder' ? d.ai : 'none'; })
    // A failed check is not an answer: don't keep 'none' for 10 minutes; the next open asks again (Carlos #14).
    .catch(() => { if (levelCheck?.promise === promise) levelCheck = null; return 'none'; });
  levelCheck = { at: Date.now(), promise };
  return promise;
}

// ── The floating chat: one chat for the whole app, so the owner can talk to ROAMiQ AI and watch the rig ──
// No dimming. Wide screens: a panel docked to the right edge. Phones: a bottom sheet (half height; full while
// typing). Minimized, it's a bubble showing what the AI is doing, a new answer, or a change that needs an OK.
// It lives on <body>, outside every dashboard, so it stays (and a reply keeps streaming) across screens.
const FLOAT = 'roamiq-ai-float';
const KEEP_MS = 15 * 60 * 1000;   // a chat counts as in progress for 15 minutes after its last activity
const WIDE = 700;                 // at or above this width: right-side panel; below: bottom sheet
// Changes simple enough to approve from the bubble; anything that moves, locks, restarts or deletes opens the chat.
const QUICK = /^(Turn on|Turn off|Set|Press|Heat)\b/;

class RoamiqAiFloat extends HTMLElement {
  static get() { return document.querySelector(FLOAT) || document.body.appendChild(document.createElement(FLOAT)); }

  connectedCallback() {
    if (this.shadowRoot) return;
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        /* Dashboard controls (camera badges/channels use 10–20) must stay behind the chat,
           including its minimized approval bubble. Stay below automation modals (100)
           and fullscreen camera overlays (999). */
        :host { position:fixed; z-index:99; inset:auto; font-family:var(--paper-font-body1_-_font-family, Roboto, system-ui, sans-serif); }
        /* Keep the composer above the home indicator and, in the ROAMiQ iOS app, its floating hub pill
           (the app adds the pill's lane to the bottom safe area). The background still runs to the edge. */
        .panel { position:fixed; display:flex; flex-direction:column; background:var(--card-background-color, #fff); box-shadow:0 8px 32px rgba(0,0,0,.28); padding-bottom:env(safe-area-inset-bottom); }
        .panel[hidden], .bubble[hidden] { display:none; }
        .panel.wide { top:0; right:0; bottom:0; width:var(--w); border-left:1px solid var(--divider-color); }
        .panel.sheet { left:0; right:0; bottom:0; height:var(--h); border-radius:20px 20px 0 0; transition:height .2s ease; }
        .grab { display:flex; justify-content:center; padding:8px 0 2px; touch-action:none; cursor:grab; }
        .grab i { width:40px; height:5px; border-radius:3px; background:var(--divider-color, #ccc); }
        .panel.wide .grab { display:none; }
        .panel roamiq-ai-agent-card { flex:1; min-height:0; display:block; }
        * { box-sizing:border-box; }
        .bubble { position:fixed; bottom:calc(20px + env(safe-area-inset-bottom)); display:flex; flex-direction:column; justify-content:center; gap:8px; max-width:min(340px, calc(100vw - 120px));
          padding:10px 16px; min-height:44px; border-radius:22px; border:1px solid var(--divider-color); background:var(--card-background-color, #fff);
          color:var(--primary-text-color); box-shadow:0 4px 18px rgba(0,0,0,.25); cursor:pointer; font:inherit; text-align:left; }
        .bubble.right { right:96px; }
        .bubble.left { left:16px; }
        .bubble.ask { border-color:#f5a623; box-shadow:0 0 0 2px #f5a62366, 0 4px 18px rgba(0,0,0,.25); border-radius:16px; cursor:default; }
        .line { display:flex; align-items:center; gap:10px; min-width:0; }
        .text { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:14px; }
        .orb { flex:none; width:14px; height:14px; border-radius:50%; background:radial-gradient(circle at 35% 35%, #7fe0ff, #00bfff 55%, #0077aa); }
        .orb.busy { animation:pulse 1.2s ease-in-out infinite; }
        @keyframes pulse { 50% { transform:scale(.7); opacity:.6; } }
        .dot { flex:none; width:10px; height:10px; border-radius:50%; background:#00bfff; }
        .tag { flex:none; font-size:11px; padding:1px 8px; border-radius:10px; background:rgba(255,152,0,.2); }
        .acts { display:flex; gap:8px; }
        .acts button { min-height:44px; min-width:44px; border:none; border-radius:22px; padding:0 18px; font:inherit; cursor:pointer; }
        .acts .yes { background:var(--primary-color, #03a9f4); color:var(--text-primary-color, #fff); }
        .acts .no { background:var(--secondary-background-color, #eee); color:var(--primary-text-color); }
        .bubble:focus-visible, .acts button:focus-visible { outline:2px solid #00bfff; outline-offset:2px; }
        .sr { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; }
        @media (prefers-reduced-motion: reduce) { .orb.busy { animation:none; } .panel.sheet { transition:none; } }
      </style>
      <section class="panel" role="complementary" aria-label="ROAMiQ AI chat" hidden><div class="grab" aria-hidden="true"><i></i></div></section>
      <div class="bubble" hidden></div>
      <div class="sr" aria-live="polite"></div><div class="sr" aria-live="assertive"></div>`;
    this.panel = root.querySelector('.panel');
    this.bubble = root.querySelector('.bubble');
    [this.polite, this.urgent] = root.querySelectorAll('.sr');
    this.state = { running: false, step: '', items: null, unread: false, preview: '', note: '' };
    this.mode = 'closed';
    this.size = 'half';
    this.card = document.createElement('roamiq-ai-agent-card');
    this.card.embedded = true; this.card.floating = true;
    this.card.setConfig({ height: '100%', title: 'ROAMiQ AI' });
    this.panel.appendChild(this.card);
    this.card.addEventListener('agent-state', (e) => this.onState(e.detail));
    this.card.addEventListener('minimize-chat', () => this.minimize());
    this.card.addEventListener('close-chat', () => this.close());
    // The chat lives outside the app's own page tree: hand its "show this camera" to the app.
    this.card.addEventListener('hass-more-info', (e) => {
      e.stopPropagation();
      document.querySelector('home-assistant')?.dispatchEvent(new CustomEvent('hass-more-info', { detail: e.detail, bubbles: true, composed: true }));
      this.minimize();
    });
    this.panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); this.minimize(); } });
    this.panel.addEventListener('focusin', (e) => { if (!this.wide && e.composedPath()[0]?.tagName === 'TEXTAREA') this.setSize('full'); });
    this.panel.addEventListener('focusout', (e) => { if (!this.wide && e.composedPath()[0]?.tagName === 'TEXTAREA' && !e.composedPath()[0].value) this.setSize('half'); });
    this.grab();
    addEventListener('resize', () => this.layout());
    // Keep the chat's view of the app current (camera tiles, user) on every screen.
    this.timer = setInterval(() => this.tick(), 3000);
    let saved = null; try { saved = JSON.parse(localStorage.getItem(FLOAT) || 'null'); } catch { /* private mode */ }
    this.at = saved?.at || 0;
    if (saved && saved.mode !== 'closed' && Date.now() - this.at < KEEP_MS) this.show('min');
  }

  get wide() { return innerWidth >= WIDE; }
  get busy() { return this.state.running || !!this.state.items; }
  set hass(hass) { this._hass = hass; if (this.mode !== 'closed') this.card.hass = hass; }
  appHass() { return document.querySelector('home-assistant')?.hass || this._hass; }

  // Swipe the sheet's handle down to make it smaller (full, half, bubble); tap it to switch half/full.
  grab() {
    const handle = this.panel.querySelector('.grab'); let y0 = null;
    handle.addEventListener('pointerdown', (e) => { y0 = e.clientY; handle.setPointerCapture(e.pointerId); });
    handle.addEventListener('pointerup', (e) => {
      if (y0 === null) return; const dy = e.clientY - y0; y0 = null;
      if (dy > 50) this.size === 'full' ? this.setSize('half') : this.minimize();
      else if (dy < -50 || Math.abs(dy) < 8) this.setSize(this.size === 'full' ? 'half' : 'full');
    });
  }
  setSize(size) { this.size = size; this.layout(); }

  open(seed, roles) {
    if (roles) this.card.roles = roles;
    const wasOpen = this.mode === 'open';
    this.show('open');
    if (seed) this.card.seed = seed;
    this.state.unread = false; this.state.note = '';
    if (!wasOpen) requestAnimationFrame(() => {
      // Desktop: type right away. Touch: no keyboard popping up over the rig until they tap the box.
      const input = this.card.shadowRoot?.querySelector('textarea');
      if (matchMedia('(pointer: fine)').matches) input?.focus(); else this.card.shadowRoot?.querySelector('.title')?.focus?.();
    });
    this.render();
  }
  minimize() { if (this.mode === 'closed') return; this.show('min'); this.bubble.focus(); }
  // Closing never throws away a reply in progress or a change waiting for an OK: it minimizes instead.
  close() { this.busy ? this.minimize() : this.show('closed'); }

  show(mode) {
    this.mode = mode;
    if (mode !== 'closed') this.card.hass = this.appHass();
    if (mode === 'open') this.state.unread = false;
    this.touch();
    this.layout();
    this.render();
  }
  touch() {
    if (this.mode !== 'closed') this.at = Date.now();
    try { localStorage.setItem(FLOAT, JSON.stringify({ mode: this.mode, at: this.at })); } catch { /* private mode */ }
  }

  layout() {
    const open = this.mode === 'open', wide = this.wide;
    this.panel.hidden = !open;
    this.panel.className = `panel ${wide ? 'wide' : 'sheet'}`;
    this.panel.style.setProperty('--w', innerWidth >= 1280 ? '400px' : '360px');
    this.panel.style.setProperty('--h', this.size === 'full' ? 'calc(100% - 24px)' : '55%');
    // The ROAMiQ dashboard makes room for the panel; other screens are covered on the right.
    dispatchEvent(new CustomEvent(FLOAT, { detail: { visible: this.mode !== 'closed', panel: open && wide ? parseInt(this.panel.style.getPropertyValue('--w'), 10) : 0 } }));
  }

  tick() {
    if (this.mode === 'closed') return;
    const hass = this.appHass(); if (hass && hass !== this.card._hass) this.card.hass = hass;
    // A quiet, minimized chat fades away 15 minutes after its last activity.
    if (this.mode === 'min' && !this.busy && Date.now() - this.at > KEEP_MS) this.show('closed');
  }

  onState(s) {
    const st = this.state;
    if (s.phase === 'running') { st.running = true; st.items = null; st.step = s.step || ''; st.note = ''; }
    else if (s.phase === 'approval') {
      st.running = false; st.items = s.items || null;
      this.urgent.textContent = `ROAMiQ AI needs your OK: ${(s.items || []).map((i) => i.label).join(', ')}`;
      if (this.mode === 'closed') this.show('min');
    } else if (s.phase === 'done') {
      st.running = false; st.items = null; st.step = '';
      if (s.answered) {
        this.polite.textContent = 'ROAMiQ AI replied';
        if (this.mode !== 'open') {
          st.unread = true; st.preview = (s.preview || '').replace(/\s+/g, ' ').trim();
          clearTimeout(this.previewTimer);
          this.previewTimer = setTimeout(() => { st.preview = ''; this.render(); }, 6000);
        }
      }
    } else if (s.phase === 'idle') { st.running = false; }
    else if (s.phase === 'navigated') {
      // On a phone the new screen gets the whole view; the bubble says where it went.
      if (!this.wide && this.mode === 'open') { st.note = `Opened ${this.pageName(s.path)}`; this.show('min'); }
    }
    if (s.phase === 'running' && st.wasApproval && !this.wide && this.size === 'full') this.setSize('half');
    st.wasApproval = s.phase === 'approval';
    this.touch();
    this.render();
  }
  pageName(path) {
    const key = String(path || '').split('/')[1] || '';
    const panel = this.appHass()?.panels?.[key];
    const name = panel?.title || key.replace(/^roamiq-/, '').replace(/[-_]/g, ' ');
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : 'the screen';
  }

  render() {
    const b = this.bubble, st = this.state;
    b.hidden = this.mode !== 'min';
    b.className = `bubble ${this.wide ? 'right' : 'left'}`;
    if (b.hidden) return;
    const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
    const practice = this.card.practice ? el('span', { className: 'tag', textContent: 'Practice' }) : '';
    const line = (orb, text) => el('div', { className: 'line' }, orb, el('span', { className: 'text', textContent: text }), practice);
    b.onclick = () => this.open(); b.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.open(); } };
    b.setAttribute('role', 'button'); b.tabIndex = 0; b.setAttribute('aria-label', 'Open ROAMiQ AI chat');
    if (st.items?.length) {
      b.classList.add('ask'); b.onclick = null; b.onkeydown = null; b.removeAttribute('role'); b.removeAttribute('aria-label'); b.tabIndex = -1;
      const one = st.items.length === 1 && QUICK.test(st.items[0].label);
      const yes = el('button', { type: 'button', className: 'yes', textContent: one ? 'Approve' : 'Review' });
      const kids = [line(el('i', { className: 'orb' }), one ? `${st.items[0].label}?` : st.items.length === 1 ? `Needs your OK: ${st.items[0].label}` : `${st.items.length} changes need your OK`), el('div', { className: 'acts' }, yes)];
      if (one) {
        const no = el('button', { type: 'button', className: 'no', textContent: 'Not now' });
        kids[1].appendChild(no);
        const { id, label } = st.items[0];
        // Stays minimized: the owner approved from here to keep watching the rig.
        const decide = (e, value) => { e.stopPropagation(); st.items = null; this.card.decide({ [id]: value }, `${value ? 'Approved' : 'Not now'}: ${label}`); this.render(); };
        yes.onclick = (e) => decide(e, true);
        no.onclick = (e) => decide(e, false);
      } else yes.onclick = (e) => { e.stopPropagation(); this.open(); };
      b.replaceChildren(...kids);
      return;
    }
    if (st.running) return b.replaceChildren(line(el('i', { className: 'orb busy' }), st.step || 'Working on it'));
    if (st.note) return b.replaceChildren(line(el('i', { className: 'orb' }), st.note));
    if (st.unread) return b.replaceChildren(line(el('i', { className: 'dot' }), st.preview || 'New answer'));
    b.replaceChildren(line(el('i', { className: 'orb' }), 'ROAMiQ AI'));
  }
}
if (!customElements.get(FLOAT)) customElements.define(FLOAT, RoamiqAiFloat);

// The ROAMiQ AI console card's chat window hosts this card when the plan includes ROAMiQ AI: its "Ask"
// pill, suggestion chips and settings button open the window, and a chip's question is asked on open.
// Otherwise (and in demo mode) every method is the console's own, so the dashboard is exactly as before.
export function installConsoleAgent(Console, html, nothing) {
  const proto = Console.prototype;
  const old = { open: proto._openChat, send: proto._send, overlay: proto._chatOverlay, dock: proto._mvpDock, panel: proto._mvpPanel,
    refresh: proto._mvpRefresh, mic: proto._mvpMicBtn, settings: proto._mvpSettingsOpen };
  const on = (c) => !c._config?.demo && (c._agentLevel === 'assistant' || c._agentLevel === 'builder');
  // The console's own check runs as always; once the plan says ROAMiQ AI, the agent takes over.
  if (old.refresh) proto._mvpRefresh = function () {
    const first = old.refresh.call(this);
    if (!this._config?.demo) {
      agentLevel(this.hass).then((level) => {
        this._agentLevel = level;
        if (!on(this)) return;
        const s = this._mvpState(); s.checked = true; s.loading = false; s.status = { enabled: true }; this.requestUpdate();
      });
    }
    return first;
  };
  // One floating chat for the whole app. While it shows (open or as a bubble) the Ask pill steps aside, and
  // while its panel is docked on the right this dashboard narrows to make room instead of being covered.
  const consoles = new Set();
  let floatState = { visible: false, panel: 0 };
  addEventListener(FLOAT, (e) => {
    floatState = e.detail;
    for (const c of consoles) {
      if (!c.isConnected) { consoles.delete(c); continue; }
      c.style.transition = 'margin-right .2s ease';
      c.style.marginRight = floatState.panel ? `${floatState.panel}px` : '';
      c.requestUpdate();
    }
  });
  const float = (c) => {
    consoles.add(c);
    const f = RoamiqAiFloat.get();
    f.hass = c.hass;
    return f;
  };
  if (old.dock) proto._mvpDock = function () {
    if (!on(this)) return old.dock.call(this);
    consoles.add(this);
    if (floatState.visible) return nothing;
    return html`<div class="askdock"><button class="askpill" aria-label="Ask ROAMiQ" @click=${() => this._openChat()}><i class="orb sm"></i><span>Ask about your rig…</span></button></div>`;
  };
  if (old.panel) proto._mvpPanel = function () { return on(this) ? nothing : old.panel.call(this); };
  if (old.mic) proto._mvpMicBtn = function () { return on(this) ? nothing : old.mic.call(this); };
  if (old.settings) proto._mvpSettingsOpen = function () { return on(this) ? this._openChat() : old.settings.call(this); };
  proto._openChat = function (seed) {
    if (!on(this)) return old.open?.call(this, seed);
    float(this).open(seed || '', consoleRoles(this._config));
  };
  proto._send = function (text) {
    if (!on(this)) return old.send?.call(this, text);
    this._openChat(text || this._chat?.draft || '');
  };
  proto._chatOverlay = function () {
    if (!on(this)) return old.overlay ? old.overlay.call(this) : nothing;
    // The chat itself floats on the page (see RoamiqAiFloat); this keeps it fed with the dashboard's view.
    float(this);
    return nothing;
  };
}
