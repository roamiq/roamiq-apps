// ROAMiQ AI: puts the hub's chat on every screen. Installed by the ROAMiQ Cloud add-on into
// /config/www/roamiq-ai-app/ and registered as a dashboard resource (ai_card.install_agent_card).
// __VERSION__ is replaced at install so a new add-on version re-fetches the card.
//
// The chat card is imported only when a screen needs this loader's Ask button. A dashboard with a
// ROAMiQ console card on it has its own Ask button for the same chat (and on ROAMiQ hubs the console
// brings its own copy of the card), so there this loader stays out of the way.

const FLOAT = 'roamiq-ai-float';
const CONSOLE = 'roamiq-ai-console-card';
const CARD_URL = './roamiq-ai-agent-card.js?v=__VERSION__';
const appHass = () => document.querySelector('home-assistant')?.hass;
const float = () => document.querySelector(FLOAT) || document.body.appendChild(document.createElement(FLOAT));

// Dashboards set up before this version have a `custom:roamiq-ai-card` card from the old chat.
// Keep it from showing an error; the chat itself now opens from the button.
if (!customElements.get('roamiq-ai-card')) {
  customElements.define('roamiq-ai-card', class extends HTMLElement {
    setConfig() { this.style.display = 'none'; }
    getCardSize() { return 0; }
  });
}

// Screens where the app's own round add button sits in the same bottom-right corner ("+ Create
// automation", "+ Add integration", "+ Add device"): the Ask button stays off them so it never covers it.
const APP_SCREENS = /^\/(config|hassio|developer-tools|profile)(\/|$)/;
function appScreen() {
  const where = globalThis.location || {};
  return APP_SCREENS.test(where.pathname || '') || /[?&]edit=1(&|$)/.test(where.search || '');
}

// Is a console card on the screen now, or is the dashboard being edited ("+ Add card" sits in that
// corner)? Dashboards live in shadow roots under <home-assistant>.
function onScreen() {
  const roots = [document];
  let editing = false;
  for (let i = 0; i < roots.length; i++) {
    if (roots[i].querySelector(CONSOLE)) return { console: true, editing };
    for (const el of roots[i].querySelectorAll('*')) {
      if (el.localName === 'hui-root' && el.lovelace?.editMode) editing = true;
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  return { console: false, editing };
}
function stayOff() {
  if (appScreen()) return true;
  const screen = onScreen();
  return screen.console || screen.editing;
}

let card = null;          // the chat card module, once imported
let level = null;         // 'none' | 'assistant' | 'builder', from the hub
let levelAt = 0;
let wanted = false;       // should the button show on this screen
let floatShown = false;   // the chat is open or a bubble: it has its own controls
let button = null;
let busy = null;
let warned = false;

function render() {
  if (wanted && !button) {
    button = document.createElement('button');
    button.setAttribute('aria-label', 'Ask ROAMiQ AI');
    button.title = 'Ask ROAMiQ AI';
    Object.assign(button.style, {
      position: 'fixed', right: '20px', bottom: 'calc(20px + env(safe-area-inset-bottom))', zIndex: 98,
      width: '56px', height: '56px', borderRadius: '50%', border: 'none', cursor: 'pointer',
      background: 'radial-gradient(circle at 35% 35%, #7fe0ff, #00bfff 55%, #0077aa)',
      boxShadow: '0 4px 18px rgba(0,0,0,.3)',
    });
    button.onclick = () => { const f = float(); f.hass = appHass(); f.open(); };
    document.body.appendChild(button);
  }
  if (button) button.style.display = wanted && !floatShown ? '' : 'none';
}

async function check() {
  const hass = appHass();
  if (!hass) return;
  // The chat follows the app's current connection (it changes on reconnect).
  const f = document.querySelector(FLOAT);
  if (f && f._hass !== hass) f.hass = hass;
  if (stayOff()) { wanted = false; return render(); }
  card ||= await import(CARD_URL);
  // The plan rarely changes: ask again after 10 minutes, or after a minute while it says 'none'.
  const age = Date.now() - levelAt;
  if (level === null || age > 10 * 60 * 1000 || (level === 'none' && age > 60 * 1000)) {
    level = await card.agentLevel(hass);
    levelAt = Date.now();
  }
  // The screen may have changed while the hub answered.
  wanted = level !== 'none' && !stayOff();
  render();
}

// One check at a time; returns the running one.
function sync() {
  busy ||= check()
    .catch((e) => { if (!warned) console.warn('ROAMiQ AI:', e); warned = true; })
    .finally(() => { busy = null; });
  return busy;
}

// Loaded twice (an old and a new resource during an update)? The first copy does the work.
if (!window.__roamiqAiLoader) {
  window.__roamiqAiLoader = { sync };
  addEventListener(FLOAT, (e) => { floatShown = !!e.detail?.visible; render(); });
  // A new dashboard view renders a moment after navigation.
  addEventListener('location-changed', () => { setTimeout(sync, 300); setTimeout(sync, 1500); });
  setInterval(sync, 2000);
  sync();
}
