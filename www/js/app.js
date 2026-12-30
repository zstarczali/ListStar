// ListStar – main UI shell: toolbar, panes, lists and folders, settings, about,
// self-update and the sync schedule. Tasks: view.js / tasks.js, tree: sidebar.js,
// files: store.js, sync: sync.js, notifications and places: reminders.js.

import { invoke, h, icon, toast, modal, confirmDlg, contextMenu, debounce, initUiState, uiGet, uiSet, editMenu, splitter, relTime, isMobile, closeMenu } from './util.js';
import { t, setLang, getLang } from './i18n.js';
import { lib, reload, flush, unsaved, onLibrary, onSaved, dirOf, nameOf, stemOf, joinRel, titleOf } from './store.js';
import { openTasks } from './tasks.js';
import { createView, VIEWS } from './view.js';
import { createSidebar, markItems } from './sidebar.js';
import { createSyncer, syncSettingsPane } from './sync.js';
import { initReminders, applyPlan, applySoon, takeOpened, permissionBox, listPlacesDlg, locateQuietly } from './reminders.js';

// ───────────────────────── state ─────────────────────────

const S = {
  settings: null,
  view: '',        // "list:Home/Shopping.md" | "view:today" | '' (welcome)
  query: '',       // search in the tasks
  busy: 0,
  busyLabel: '',
  syncText: '',
  syncInfo: [],
  donationVisible: false,
  update: null,
  listsDir: '',
};

async function saveSettings() {
  try { await invoke('save_settings', { settings: S.settings }); } catch (e) { toast(String(e), 'err'); }
}
const saveLater = debounce(() => saveSettings(), 400);
const curList = () => (S.view.startsWith('list:') ? lib.lists.get(S.view.slice(5)) || null : null);

/** Opens a list or a smart view. */
function go(view, { keepPane = false } = {}) {
  S.query = '';
  sidebar.clearSearch();
  S.view = view;
  S.settings.last_view = view;
  saveLater();
  if (view.startsWith('list:')) sidebar.reveal(view.slice(5));
  if (!keepPane) showList(false);
  renderAll();
}

/** After a reload: a list that is gone (deleted, renamed elsewhere) is not shown any more. */
function fixView() {
  if (S.view.startsWith('list:') && !curList()) S.view = '';
  if (S.view.startsWith('view:') && !VIEWS[S.view.slice(5)]) S.view = '';
  if (!S.view && lib.lists.size) { S.view = 'view:today'; showList(true); }
  if (!lib.lists.size) S.view = '';
}

const syncer = createSyncer({
  settings: () => S.settings,
  flush: () => flush(),
  setBusy: (on, label) => setBusy(on, label),
  status: (text) => { S.syncText = text; renderStatusbar(); },
  after: async () => { await reload(); fixView(); renderAll(); await loadSyncInfo(); },
});

// ───────────────────────── theme / zoom / language ─────────────────────────

function applyLang() {
  setLang(S.settings.ui_language || 'auto');
  invoke('set_ui_language', { lang: getLang() }).catch(() => {});
}

function applyTheme() {
  let th = S.settings.theme;
  if (th === 'system') th = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  document.documentElement.dataset.theme = th;
  document.documentElement.style.setProperty('--font-size', (S.settings.font_size || 13) + 'px');
}

const ZOOMS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const zoomNow = () => S.settings?.zoom || 1;
function applyZoom() { invoke('set_zoom', { scale: zoomNow() }).catch(() => {}); }
function setZoom(z) {
  z = Math.max(ZOOMS[0], Math.min(ZOOMS[ZOOMS.length - 1], Math.round(z * 100) / 100));
  if (z === zoomNow()) return;
  S.settings.zoom = z;
  applyZoom();
  saveLater();
  toast(t('Nagyítás: {0}%', Math.round(z * 100)), 'info', 1200);
  renderStatusbar();
}
function zoomStep(dir) {
  const z = zoomNow();
  if (dir === 0) return setZoom(1);
  const next = dir > 0 ? ZOOMS.find((x) => x > z + 0.001) : [...ZOOMS].reverse().find((x) => x < z - 0.001);
  if (next) setZoom(next);
}

// The toolbar button flips between plain dark and light; the rest is in Settings.
const THEME_UI = { dark: ['Sötét', 'moon'], light: ['Világos', 'sun'] };
const LIGHT_THEMES = ['light', 'modern'];
const nextBasicTheme = () => (LIGHT_THEMES.includes(document.documentElement.dataset.theme) ? 'dark' : 'light');
function toggleTheme() {
  S.settings.theme = nextBasicTheme();
  applyTheme();
  saveSettings();
  renderAll();
}

let busyTimer = 0;
function setBusy(on, label = '') {
  S.busy = Math.max(0, S.busy + (on ? 1 : -1));
  S.busyLabel = on ? label : S.busy ? S.busyLabel : '';
  clearTimeout(busyTimer);
  const bar = document.getElementById('busybar');
  if (S.busy) busyTimer = setTimeout(() => bar.classList.add('on'), 150);
  else bar.classList.remove('on');
  renderToolbar();
  renderStatusbar();
}

// ───────────────────────── lists and folders ─────────────────────────

async function askName(title, label, value = '', okLabel = 'OK') {
  const inp = h('input.inp', { value, spellcheck: 'false' });
  const res = await modal({ title, body: h('label.field', h('span', label), inp), buttons: [{ label: t('Mégse'), value: null }, { label: okLabel, value: () => inp.value, primary: true }] });
  return res == null ? null : res.trim();
}

async function newList(dir = '') {
  const title = await askName(t('Új lista'), dir ? t('Név (a(z) „{0}” mappában)', dir) : t('Név'), '', t('Létrehozás'));
  if (!title) return null;
  try {
    const rel = await invoke('create_list', { dir, title });
    await reload();
    go('list:' + rel);
    view.focusAdd();
    syncAfterSave();
    return rel;
  } catch (e) { toast(String(e), 'err'); return null; }
}

async function newFolder(parent = '') {
  const name = await askName(t('Új mappa'), parent ? t('Név (a(z) „{0}” mappában)', parent) : t('Név'), '', t('Létrehozás'));
  if (!name) return;
  try {
    const rel = await invoke('create_folder', { parent, name });
    sidebar.reveal(rel + '/x');
    await reload();
  } catch (e) { toast(String(e), 'err'); }
}

/** The list tasks typed into a smart view go to; made when needed. */
async function inbox() {
  const rel = uiGet('ls.inbox') || t('Teendők') + '.md';
  if (lib.lists.has(rel)) return lib.lists.get(rel);
  const found = [...lib.lists.values()].find((l) => ['Teendők.md', 'Tasks.md'].includes(l.rel));
  if (found) return found;
  try {
    const made = await invoke('create_list', { dir: '', title: t('Teendők') });
    await reload();
    return lib.lists.get(made) || null;
  } catch (e) { toast(String(e), 'err'); return null; }
}

async function relocate(from, to, title = null) {
  if (from === to && !title) return;
  if (!(await flush())) return;
  try {
    await invoke('rename_entry', { from, to, title });
    const open = S.view.startsWith('list:') ? S.view.slice(5) : '';
    if (open === from || open.startsWith(from + '/')) S.view = 'list:' + to + open.slice(from.length);
    if (uiGet('ls.inbox') === from) uiSet('ls.inbox', to);
    sidebar.reveal(to);
    await reload();
    fixView();
    renderAll();
    syncAfterSave();
  } catch (e) { toast(String(e), 'err'); }
}

async function rename(rel, isDir) {
  const l = lib.lists.get(rel);
  const old = isDir ? nameOf(rel) : titleOf(l);
  const name = await askName(isDir ? t('Mappa átnevezése') : t('Lista átnevezése'), t('Új név'), old, t('Átnevezés'));
  if (!name || name === old) return;
  try {
    const to = await invoke('list_path_for', { dir: dirOf(rel), title: name });
    await relocate(rel, isDir ? to.replace(/\.md$/, '') : to, isDir ? null : name);
  } catch (e) { toast(String(e), 'err'); }
}

const move = (rel, dir) => relocate(rel, joinRel(dir, nameOf(rel)));

async function moveDlg(rel, isDir) {
  const dirs = ['', ...lib.dirs.filter((d) => !isDir || (d !== rel && !d.startsWith(rel + '/')))].sort((a, b) => a.localeCompare(b));
  const sel = h('select.inp', dirs.map((d) => h('option', { value: d }, d || t('(legfelső szint)'))));
  sel.value = dirOf(rel);
  const dir = await modal({ title: t('Áthelyezés'), body: h('label.field', h('span', t('Melyik mappába kerüljön a(z) „{0}”?', isDir ? nameOf(rel) : stemOf(rel))), sel),
    buttons: [{ label: t('Mégse'), value: null }, { label: t('Áthelyezés'), value: () => sel.value, primary: true }] });
  if (dir != null) move(rel, dir);
}

async function remove(rel, isDir) {
  const text = isDir ? t('Törlöd a(z) „{0}” mappát és minden listáját? (Lomtárba kerülnek; a szinkron a többi helyről is törli őket.)', rel)
    : t('Törlöd a(z) „{0}” listát? (Lomtárba kerül; a szinkron a többi helyről is törli.)', titleOf(lib.lists.get(rel)));
  if (!(await confirmDlg(t('Törlés'), text, t('Törlés'), true))) return;
  if (!(await flush())) return;
  try {
    await invoke('delete_entry', { rel });
    await reload();
    fixView();
    renderAll();
    syncAfterSave();
  } catch (e) { toast(String(e), 'err'); }
}

const pathOf = (rel) => invoke('entry_path', { rel });
const reveal = (rel) => pathOf(rel).then((p) => invoke('reveal_in_explorer', { path: p })).catch((e) => toast(String(e), 'err'));

/** The list as text, for a message or an e-mail. */
function copyList(l) {
  const text = titleOf(l) + '\n' + openTasks(l.doc).map((x) => '- ' + x.title).join('\n');
  navigator.clipboard.writeText(text).then(() => toast(t('Vágólapra másolva'), 'ok', 1500)).catch((e) => toast(String(e), 'err'));
}

const listMenu = (l) => [
  ...markItems(l),
  { label: t('Helyek: jelzés a boltban…'), icon: 'pin', action: () => listPlacesDlg(l) },
  '-',
  { label: t('Átnevezés…'), icon: 'rename', key: 'F2', action: () => rename(l.rel, false) },
  { label: t('Áthelyezés…'), icon: 'move', action: () => moveDlg(l.rel, false) },
  { label: t('Másolás szövegként'), icon: 'copy', action: () => copyList(l) },
  isMobile ? null : { label: t('Megnyitás külső programmal'), icon: 'open', action: () => pathOf(l.rel).then((p) => invoke('open_file', { path: p })).catch((e) => toast(String(e), 'err')) },
  isMobile ? null : { label: t('Megjelenítés a mappában'), icon: 'folderOpen', action: () => reveal(l.rel) },
  '-',
  { label: t('Törlés (lomtárba)'), icon: 'trash', danger: true, action: () => remove(l.rel, false) },
];

const ctx = {
  settings: () => S.settings,
  saveLater: () => saveLater(),
  current: () => S.view,
  query: () => S.query,
  go,
  search: (q, open) => {
    S.query = q;
    // on a phone the results are on the other pane: Enter shows them
    if (q && (open || !onePane())) showList(false);
    if (!q && onePane()) showList(true);
    renderAll();
  },
  newList, newFolder, rename, remove, move, moveDlg, reveal, listMenu, inbox, welcome,
};
const view = createView(ctx);
const sidebar = createSidebar(ctx);

// ───────────────────────── sync schedule ─────────────────────────

const syncAfterSave = debounce(() => {
  if (S.settings.sync_on_save && (S.settings.targets || []).some((x) => x.enabled)) syncer.syncAll();
}, 6000);

let lastAuto = Date.now();
function startAutoSync() {
  setInterval(() => {
    const min = S.settings.auto_sync_min || 0;
    if (min > 0 && Date.now() - lastAuto >= min * 60000) { lastAuto = Date.now(); syncer.syncAll(); }
  }, 30000);
}
function syncNow() { lastAuto = Date.now(); syncer.syncAll({ manual: true }); }

async function loadSyncInfo() {
  S.syncInfo = await invoke('sync_info').catch(() => []);
  renderStatusbar();
  renderToolbar();
}

// ───────────────────────── rendering ─────────────────────────

function renderAll() {
  renderToolbar();
  sidebar.draw();
  view.draw();
  renderStatusbar();
}
/** Counts and rows after a change of a task, at most once per frame. */
let queued = false;
function renderSoon() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; renderAll(); });
}

const viewTitle = () => (S.query ? t('Keresés') : curList() ? titleOf(curList()) : S.view.startsWith('view:') ? VIEWS[S.view.slice(5)].name() : 'ListStar');

function tb(label, ic, action, { disabled, title, cls = '', badge } = {}) {
  return h('button.tb' + cls, { disabled: disabled || null, title: title || label, on: { click: action } }, icon(ic), h('span', label), badge ? h('span.badge', badge) : null);
}

function syncSummary() {
  const enabled = (S.settings.targets || []).filter((x) => x.enabled);
  const infos = S.syncInfo.filter((i) => enabled.some((x) => x.id === i.id));
  const failed = infos.filter((i) => i.last_sync && !i.ok);
  const last = Math.max(0, ...infos.map((i) => i.last_sync || 0));
  return { enabled, failed, last };
}

function renderToolbar() {
  const el = document.getElementById('toolbar');
  if (isMobile) { renderMobileToolbar(el); return; }
  const l = curList();
  const dir = l ? dirOf(l.rel) : '';
  const nextTheme = nextBasicTheme();
  const sy = syncSummary();
  const syncing = syncer.isRunning();
  el.replaceChildren(
    h('div.repo-title', { title: l ? l.rel : '' }, h('span.rn', viewTitle()),
      h('span.rb', icon(l ? 'folder' : 'star'), l ? dir || t('Listák') : t('Teendők szinkronban'))),
    h('div.tb-sep'),
    tb(t('Új lista'), 'newList', () => newList(dir), { title: t('Új lista (Ctrl+N)') }),
    tb(t('Új mappa'), 'newFolder', () => newFolder(dir), { title: t('Új mappa (Ctrl+Shift+N)') }),
    h('div.tb-sep'),
    tb(syncing ? t('Szinkron…') : t('Szinkron'), 'sync', () => syncNow(), {
      cls: syncing ? '.syncing' : '',
      badge: sy.failed.length ? '!' : null,
      title: sy.enabled.length ? t('Szinkronizálás most (F5)') + (sy.last ? '\n' + t('Utolsó: {0}', relTime(sy.last / 1000)) : '') + (sy.failed.length ? '\n' + sy.failed.map((f) => '✗ ' + f.msg).join('\n') : '')
        : t('Nincs szinkron cél – kattints a beállításhoz'),
    }),
    h('div.tb-sep'),
    tb(t('Keresés'), 'search', () => sidebar.focusSearch(), { title: t('Keresés a feladatokban (Ctrl+F)') }),
    h('div.tb-spacer'),
    tb(t(THEME_UI[nextTheme][0]), THEME_UI[nextTheme][1], toggleTheme, { title: t('Váltás sötét és világos téma között (a többi téma a Beállításokban)') }),
    ...(S.donationVisible ? [h('span.tb-donate', tb(t('Vegyél nekem egy kávét'), 'coffee', () => openDonate(), { title: t('A ListStar ingyenes. Ha hasznos neked, egy kis adománnyal támogathatod a fejlesztést.') }))] : []),
    tb(t('Beállítások'), 'settings', () => settingsDlg()),
    tb(t('Névjegy'), 'info', () => aboutDlg(), { title: t('A ListStar névjegye (F1)') }),
  );
}

// ───────────────────────── phone layout ─────────────────────────

/** Narrow screen: either the tree of the lists or the open list is shown. */
const onePane = () => isMobile && innerWidth <= 720;
const listShown = () => document.body.classList.contains('show-list');
function showList(on) {
  if (!isMobile || listShown() === on) return;
  document.body.classList.toggle('show-list', on);
  if (on) document.activeElement?.blur?.();
  renderToolbar();
  renderStatusbar();
}

/** What the Back button closes now, the topmost first; null = leave the app. */
function backAction() {
  if (document.querySelector('.menu')) return closeMenu;
  const x = [...document.querySelectorAll('.overlay')].pop();
  if (x) return () => { if (x.id === 'update-ov') x.els.close.click(); else x.querySelector('.modal-x')?.click(); };
  if (view.hasDetail()) return () => view.closeDetail();
  if (onePane() && !listShown()) return () => showList(true);
  return null;
}

/** The Back button is taken over only while there is something to close. */
function watchBack() {
  let listener = null, chain = Promise.resolve();
  const update = () => {
    chain = chain.then(async () => {
      const want = !!backAction();
      if (want && !listener) listener = await window.__TAURI__.app.onBackButtonPress(() => { backAction()?.(); });
      else if (!want && listener) { const l = listener; listener = null; await l.unregister(); }
    }).catch((e) => console.warn('back button:', e));
  };
  new MutationObserver(update).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  window.addEventListener('resize', update);
  update();
}

function renderMobileToolbar(el) {
  const list = onePane() && listShown();
  const sy = syncSummary();
  const syncing = syncer.isRunning();
  const more = (e) => contextMenu(e, [
    { label: t('Beállítások'), icon: 'settings', action: () => settingsDlg() },
    { label: t('Névjegy'), icon: 'info', action: () => aboutDlg() },
  ]);
  el.replaceChildren(...[
    onePane() && !list ? tb(t('Listák'), 'back', () => showList(true)) : null,
    h('div.repo-title', h('span.rn', onePane() && !list ? '' : 'ListStar')),
    h('div.tb-spacer'),
    tb(t('Szinkron'), 'sync', () => (sy.enabled.length ? syncNow() : settingsDlg('sync')), { cls: syncing ? '.syncing' : '', badge: sy.failed.length ? '!' : null }),
    tb(t('Továbbiak'), 'more', more),
  ].filter(Boolean));
}

function renderStatusbar() {
  const el = document.getElementById('statusbar');
  const l = curList();
  const sy = syncSummary();
  let syncEl;
  if (S.syncText) syncEl = h('span.sync-st', icon('sync', 'spin'), S.syncText);
  else if (!sy.enabled.length) syncEl = h('a', { on: { click: () => settingsDlg('sync') } }, t('Szinkron: nincs beállítva'));
  else if (sy.failed.length) syncEl = h('a.sync-st.err', { title: sy.failed.map((f) => f.msg).join('\n'), on: { click: () => syncNow() } }, icon('warnTri'), t('Szinkron hiba'));
  else syncEl = h('a.sync-st', { title: t('Szinkronizálás most (F5)'), on: { click: () => syncNow() } }, icon('sync'), sy.last ? t('Szinkron: {0}', relTime(sy.last / 1000)) : t('Szinkron: még nem futott'));
  el.replaceChildren(
    S.busy && !S.syncText ? h('span', { style: { display: 'flex', gap: '6px', alignItems: 'center' } }, icon('refresh', 'spin'), S.busyLabel || t('Folyamatban…'))
      : h('a.notes-path', { title: t('Listák mappájának megnyitása'), on: { click: () => invoke('reveal_in_explorer', { path: S.listsDir }).catch(() => {}) } }, icon('folder'), l ? l.rel : S.listsDir),
    h('span.grow'),
    syncEl,
    zoomNow() !== 1 ? h('span.zoom-status', { title: t('Nagyítás visszaállítása 100%-ra (Ctrl+0)'), on: { click: () => setZoom(1) } }, Math.round(zoomNow() * 100) + '%') : null,
    S.update?.updateAvailable ? h('span.update-status', { title: t('Kattints a telepítéshez'), on: { click: () => updateShowAvailable() } }, icon('fetch'), t('Frissítés elérhető: v{0}', S.update.latestVersion)) : null,
  );
}

/** Nothing here yet. */
function welcome() {
  const card = (ic, title, desc, key, action) => h('button.wl-card', { on: { click: action } }, icon(ic), h('b', title), h('span', desc), key ? h('kbd', key) : null);
  const sample = async () => {
    const rel = await invoke('create_list', { dir: '', title: t('Bevásárlás') }).catch((e) => { toast(String(e), 'err'); return null; });
    if (!rel) return;
    await reload();
    go('list:' + rel);
    view.focusAdd();
  };
  return h('div.welcome', h('div.welcome-box',
    h('h1', h('img', { src: 'img/icon.svg', alt: '' }), 'ListStar'),
    h('div.lead', t('Teendőlisták mappákban, szinkronban a OneDrive-val, Dropboxszal, WebDAV-val vagy bármely mappával.')),
    h('div.wl-cards',
      card('list', t('Bevásárlólista'), t('Mit kell venni? A telefon a boltban szól.'), null, sample),
      card('newList', t('Új lista'), t('Bármilyen teendőkhöz'), 'Ctrl+N', () => newList('')),
      card('newFolder', t('Új mappa'), t('Otthon, Munka, Projektek…'), 'Ctrl+Shift+N', () => newFolder('')),
      card('sync', t('Szinkron beállítása'), t('OneDrive, Dropbox, WebDAV vagy mappa'), null, () => settingsDlg('sync')))));
}

// ───────────────────────── about / donation ─────────────────────────

const DONATE_URL = 'https://www.c64va.pro/register/donate.php';
const SITE_URL = 'https://www.c64va.pro/liststar.html';
function startDonationTimer() {
  let remaining = 10 * 60 * 1000;
  let started = null;
  let timer;
  const update = () => {
    clearTimeout(timer);
    if (started !== null) remaining -= performance.now() - started;
    started = null;
    if (remaining <= 0) {
      S.donationVisible = true;
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
      renderToolbar();
    } else if (!document.hidden && document.hasFocus()) {
      started = performance.now();
      timer = setTimeout(update, remaining);
    }
  };
  window.addEventListener('focus', update);
  window.addEventListener('blur', update);
  document.addEventListener('visibilitychange', update);
  update();
}

function openDonate() {
  invoke('open_url', { url: `${DONATE_URL}?lang=${getLang() === 'hu' ? 'hu' : 'en'}` }).catch((e) => toast(String(e), 'err'));
}

async function aboutDlg() {
  let info = {};
  try { info = await invoke('app_info'); } catch { /* shown as ? */ }
  const rows = [
    [t('Verzió'), info.version || '?'],
    ['Tauri', info.tauri || '?'],
    [t('Rendszer'), info.os || '?'],
    [t('Listák mappája'), info.lists_dir || '?'],
    [t('Beállítások fájl'), info.settings_path || '?'],
  ];
  const text = 'ListStar ' + rows.map(([k, v]) => `${k}: ${v}`).join('\n');
  const features = [
    ['list', t('Listák mappákban')], ['calendar', t('Határidő, ismétlődés')], ['bell', t('Emlékeztetők')], ['pin', t('Jelzés a boltban')],
    ['folder', t('Mappa-szinkron')], ['cloud', 'OneDrive'], ['dropbox', 'Dropbox'], ['server', 'WebDAV'], ['globe', t('Magyar / English')],
  ];
  const body = h('div.about',
    h('div.about-hero',
      h('div.about-logo', h('img', { src: 'img/icon.svg', alt: 'ListStar' })),
      h('div.about-name', 'ListStar'),
      h('div.about-ver', `v${info.version || '?'}`),
      h('div.about-tag', t('Teendőlisták, szinkronban minden eszközödön.'))),
    h('div.about-feats', features.map(([ic, l]) => h('span.about-feat', icon(ic), l))),
    h('div.about-info', rows.map(([k, v]) => [h('span.k', k), h('span.v', { title: v }, v)]),
      h('span.k', t('Weboldal')), h('span.v', h('a.about-link', { title: SITE_URL, on: { click: () => invoke('open_url', { url: SITE_URL }).catch((e) => toast(String(e), 'err')) } }, SITE_URL.replace(/^https:\/\//, '')))),
    h('div.about-foot', t('Rust + Tauri 2. A NoteStar testvérprogramja (NoteStar, GitStar, FileStar, DiffStar).')),
    h('div.about-free', t('A ListStar ingyenes, MIT-licencű. Ha hasznos neked, egy kis adománnyal támogathatod a fejlesztést. Köszönöm!')),
    h('div.about-copy', '© 2026 Zsolt Tarczali'));
  const res = await modal({ title: t('Névjegy'), body, buttons: [
    { label: t('Vegyél nekem egy kávét'), value: 'donate' },
    ...(isMobile ? [] : [{ label: t('Frissítések keresése'), value: 'update' }, { label: t('Beállítások mappa'), value: 'folder' }]),
    { label: t('Másolás'), value: 'copy' },
    { label: t('Bezárás'), value: false, primary: true },
  ] });
  if (res === 'update') checkForAppUpdate();
  if (res === 'donate') openDonate();
  if (res === 'copy') { await navigator.clipboard.writeText(text).catch(() => {}); toast(t('Vágólapra másolva')); }
  if (res === 'folder' && info.settings_path) invoke('reveal_in_explorer', { path: info.settings_path }).catch((e) => toast(String(e), 'err'));
}

// ───────────────────────── settings ─────────────────────────

async function settingsDlg(startTab) {
  const s = S.settings;
  const els = {};
  const fld = (name, label, el, note, full) => { els[name] = el; return h('label.field' + (full ? '.full' : ''), h('span', label), el, note ? h('span.note', note) : null); };
  const sel = (opts, val) => { const e = h('select.inp', opts.map(([v, l]) => h('option', { value: v }, l))); e.value = String(val); return e; };
  const chk = (name, label, val) => { const e = h('input', { type: 'checkbox', checked: !!val }); els[name] = e; return h('label.chk.full', e, label); };
  const nm = (el) => { if (isMobile) el.style.display = 'none'; return el; }; // not on a phone
  const defDir = await invoke('default_lists_dir').catch(() => '');
  const listsDir = h('input.inp', { value: s.lists_dir || '', placeholder: defDir, spellcheck: 'false' });
  const browse = h('button.btn', { type: 'button', on: { click: async () => {
    const d = await invoke('plugin:dialog|open', { options: { directory: true, multiple: false, title: t('Listák mappája'), defaultPath: listsDir.value || defDir } }).catch(() => null);
    if (d) listsDir.value = Array.isArray(d) ? d[0] : d;
  } } }, t('Tallózás…'));
  // the targets are edited on a copy, committed with Save
  const work = { targets: JSON.parse(JSON.stringify(s.targets || [])) };
  await loadSyncInfo();
  const updCheck = h('input', { type: 'checkbox', checked: s.update_check !== false });
  const updServer = h('input.inp', { value: s.update_server || '', placeholder: 'https://www.c64va.pro/', spellcheck: 'false' });
  const saveUpdServer = async () => {
    try { await invoke('update_server_check', { url: updServer.value }); } catch (e) { toast(String(e), 'err'); return; }
    S.settings.update_server = updServer.value.trim();
    await saveSettings();
    checkForAppUpdate();
  };
  const inboxNow = uiGet('ls.inbox') || '';
  const inboxSel = sel([['', t('Teendők (magától létrejön)')], ...[...lib.lists.values()].map((l) => [l.rel, (dirOf(l.rel) ? dirOf(l.rel) + ' / ' : '') + titleOf(l)])], lib.lists.has(inboxNow) ? inboxNow : '');

  const tabs = [
    ['lists', t('Listák'), h('div.settings-grid',
      nm(h('label.field.full', h('span', t('Listák mappája')), h('div', { style: { display: 'flex', gap: '6px' } }, listsDir, browse),
        h('span.note', t('Itt vannak a listák sima Markdown fájlként (üres = {0}). Bármely szövegszerkesztővel is megnyithatók.', defDir)))),
      fld('inbox', t('Az itt felvett feladatok helye: Ma, Fontos, Minden nyitott'), inboxSel, null, true),
      fld('task_sort', t('Rendezés'), sel([['manual', t('Saját sorrend')], ['due', t('Határidő szerint')], ['prio', t('Fontosság szerint')], ['name', t('Név szerint')]], s.task_sort || 'manual')),
      h('div'),
      chk('show_done', t('Kész feladatok mutatása'), s.show_done !== false))],
    ['sync', t('Szinkron'), h('div.settings-grid',
      h('div.field.full', h('span', t('Szinkron célok')), syncSettingsPane(work, S.syncInfo),
        h('span.note', t('Minden cél kétirányú. Ha egy lista két eszközön is módosult, a ListStar feladatonként összefésüli a két változatot. A törölt helyi fájlok a lomtárba kerülnek.'))),
      fld('auto_sync_min', t('Automatikus szinkron'), sel([['0', t('Kikapcsolva')], ['1', t('Percenként')], ['2', t('2 percenként')], ['5', t('5 percenként')], ['10', t('10 percenként')], ['15', t('15 percenként')], ['30', t('30 percenként')], ['60', t('Óránként')]], String(s.auto_sync_min ?? 5))),
      h('div'),
      chk('sync_on_start', t('Szinkron induláskor'), s.sync_on_start !== false),
      chk('sync_on_save', t('Szinkron pár másodperccel a módosítás után'), s.sync_on_save !== false))],
    ['notify', t('Értesítések'), h('div.settings-grid',
      isMobile ? h('div.field.full', permissionBox()) : h('div.note.full', t('Az értesítéseket a telefonos ListStar küldi (Android, iOS). Az itt megadott emlékeztetők és helyek a szinkronnal jutnak el a telefonodra.')),
      chk('notify', t('Emlékeztetők küldése'), s.notify !== false),
      chk('notify_places', t('Jelzés, ha odaérek egy lista helyére (pl. boltban: mit kell venni)'), s.notify_places !== false),
      fld('notify_due_time', t('Határidős feladatok jelzése aznap'), h('input.inp', { type: 'time', value: s.notify_due_time || '' }), t('Üres = nincs jelzés. A saját emlékeztetővel rendelkező feladatok a megadott időben jeleznek.')))],
    ['look', t('Megjelenés'), h('div.settings-grid',
      fld('ui_language', t('Felület nyelve'), sel([['auto', t('Automatikus (rendszer)')], ['hu', 'Magyar'], ['en', 'English']], s.ui_language || 'auto')),
      h('div'),
      fld('theme', t('Téma'), sel([['dark', t('Sötét')], ['light', t('Világos')], ['ai', 'Neon'], ['retro', t('Retró (8 bites)')], ['modern', t('Modern (üveg)')], ['modern-dark', t('Modern sötét (üveg)')], ['system', t('Rendszer szerint')]], s.theme)),
      fld('font_size', t('Felület betűmérete'), h('input.inp', { type: 'number', min: 10, max: 20, value: s.font_size })),
      nm(fld('zoom', t('Nagyítás'), sel(ZOOMS.map((z) => [String(z), Math.round(z * 100) + '%']), String(ZOOMS.includes(zoomNow()) ? zoomNow() : 1)),
        t('Gyorsan: Ctrl + / Ctrl − / Ctrl 0, vagy Ctrl + egérgörgő.'))))],
    ['update', t('Frissítés'), h('div.settings-grid',
      h('label.chk.full', updCheck, t('Új verzió keresése induláskor')),
      h('label.field.full', h('span', t('Frissítési szerver')), h('div', { style: { display: 'flex', gap: '6px' } }, updServer,
        h('button.btn', { type: 'button', on: { click: () => saveUpdServer() } }, t('Keresés most'))),
        h('span.note', t('Elég a szerver címe (pl. https://www.c64va.pro/), a ListStar a downloads/ListStar/ mappában keresi a telepítőket. Más mappához add meg a teljes címét. Üres = alapértelmezett.'))))],
  ];
  if (isMobile) tabs.pop(); // no self-update on a phone
  const tabBtns = tabs.map(([id, label]) => h('button.stab', { type: 'button', 'data-label': label, on: { click: () => showTab(id) } }, label));
  const showTab = (id) => {
    if (!tabs.some((x) => x[0] === id)) id = 'lists';
    tabs.forEach(([tid, , el], i) => { el.classList.toggle('on', tid === id); tabBtns[i].classList.toggle('on', tid === id); });
    uiSet('ls.settingsTab', id);
  };
  showTab(startTab || uiGet('ls.settingsTab') || 'lists');
  const body = h('div.settings', h('div.settings-tabs', ...tabBtns), h('div.settings-panes', ...tabs.map(([, , el]) => el)));
  const ok = await modal({ title: t('Beállítások'), body, wide: true, buttons: [{ label: t('Mégse'), value: false }, { label: t('Mentés'), value: true, primary: true }] });
  if (!ok) return;
  await flush(); // into the old folder, before it may change
  const hadTargets = new Set((s.targets || []).filter((x) => x.enabled).map((x) => x.id));
  uiSet('ls.inbox', els.inbox.value);
  Object.assign(S.settings, {
    lists_dir: listsDir.value.trim(),
    task_sort: els.task_sort.value,
    show_done: els.show_done.checked,
    targets: work.targets,
    auto_sync_min: +els.auto_sync_min.value || 0,
    sync_on_start: els.sync_on_start.checked,
    sync_on_save: els.sync_on_save.checked,
    notify: els.notify.checked,
    notify_places: els.notify_places.checked,
    notify_due_time: els.notify_due_time.value.slice(0, 5),
    theme: els.theme.value,
    ui_language: els.ui_language.value,
    font_size: Math.max(10, Math.min(20, +els.font_size.value || 13)),
    zoom: +els.zoom.value || 1,
    update_check: updCheck.checked,
  });
  applyZoom();
  try { await invoke('update_server_check', { url: updServer.value }); S.settings.update_server = updServer.value.trim(); }
  catch (e) { toast(String(e), 'err'); }
  await saveSettings();
  S.listsDir = await invoke('lists_dir').catch(() => S.listsDir);
  applyLang();
  applyTheme();
  await reload();
  fixView();
  await loadSyncInfo();
  renderAll();
  applyPlan();
  // a new or re-enabled target syncs at once
  if (S.settings.targets.some((x) => x.enabled && !hadTargets.has(x.id))) syncer.syncAll({ manual: true });
}

// ───────────────────────── self-update ─────────────────────────

let updBusy = false;

function updateDlgEls() {
  let ov = document.getElementById('update-ov');
  if (ov) return ov.els;
  const els = {
    title: h('div.modal-h'), msg: h('div.desc.update-msg'),
    bar: h('div.update-bar-fill'), text: h('div.update-progress-text'),
    skip: h('button.btn', t('Kihagyom ezt a verziót')),
    close: h('button.btn', t('Bezárás')),
    install: h('button.btn.primary', icon('fetch'), t('Telepítés most')),
  };
  els.prog = h('div.update-progress', h('div.update-bar', els.bar), els.text);
  ov = h('div.overlay#update-ov', h('div.modal.update-dlg', els.title, h('div.modal-b', els.msg, els.prog), h('div.modal-f', els.skip, els.close, els.install)));
  ov.els = els;
  const shut = () => { if (!updBusy) { ov.remove(); document.removeEventListener('keydown', onKey, true); } };
  function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); } }
  els.close.addEventListener('click', shut);
  els.skip.addEventListener('click', () => { S.settings.update_skip = S.update?.latestVersion || ''; saveSettings(); shut(); });
  els.install.addEventListener('click', () => installUpdate());
  document.addEventListener('keydown', onKey, true);
  document.body.append(ov);
  return els;
}

function updateProgress(state, label = '') {
  const els = updateDlgEls();
  els.prog.style.display = state === null ? 'none' : '';
  els.bar.classList.toggle('indet', state === -1);
  els.bar.style.width = state >= 0 ? state + '%' : '';
  els.text.textContent = label;
}

function updateShow({ title, msg, install = false, skip = false, closeLabel = t('Bezárás') }) {
  const els = updateDlgEls();
  els.title.textContent = title;
  els.msg.textContent = msg;
  els.install.style.display = install ? '' : 'none';
  els.skip.style.display = skip ? '' : 'none';
  els.close.textContent = closeLabel;
  els.close.disabled = false;
  if (!install) updateProgress(null);
}

function updateShowAvailable() {
  const u = S.update;
  if (!u?.updateAvailable) return;
  updateShow({ title: t('Új verzió érhető el'),
    msg: t('Elérhető a ListStar {0} (most: {1}). Letöltöm és telepítem? A ListStar a telepítés után újraindul.', u.latestVersion, u.currentVersion),
    install: true, skip: true, closeLabel: t('Később') });
  updateProgress(null);
}

async function checkForAppUpdate({ silent = false } = {}) {
  if (updBusy) return;
  if (!silent) { updateShow({ title: t('Frissítések keresése'), msg: t('Új verzió keresése…') }); updateProgress(-1); }
  updBusy = true;
  let info;
  try { info = await invoke('check_for_update'); }
  catch (e) {
    updBusy = false;
    if (!silent) updateShow({ title: t('Frissítések keresése'), msg: t('A frissítés ellenőrzése nem sikerült: {0}', String(e)) });
    return;
  }
  updBusy = false;
  S.update = info;
  renderStatusbar();
  if (!info?.supported) { if (!silent) updateShow({ title: t('Frissítések keresése'), msg: t('Ezen a platformon nincs automatikus frissítés.') }); return; }
  if (!info.updateAvailable) { if (!silent) updateShow({ title: t('Frissítések keresése'), msg: t('A ListStar naprakész (v{0}).', info.currentVersion) }); return; }
  if (silent && (S.settings.update_skip === info.latestVersion || document.querySelector('.overlay'))) return;
  updateShowAvailable();
}

async function installUpdate() {
  const u = S.update;
  if (updBusy || !u?.updateAvailable) return;
  await flush();
  const els = updateDlgEls();
  updBusy = true;
  els.install.style.display = 'none';
  els.skip.style.display = 'none';
  els.close.disabled = true;
  els.msg.textContent = t('A ListStar {0} letöltése…', u.latestVersion);
  updateProgress(-1);
  let unlisten = null;
  try {
    const mb = (n) => (n / 1048576).toFixed(1);
    unlisten = await window.__TAURI__.event.listen('update-download-progress', ({ payload: { received, total } }) => {
      if (total > 0) updateProgress(Math.min(100, Math.round((received * 100) / total)), `${mb(received)} / ${mb(total)} MB`);
      else updateProgress(-1, `${mb(received)} MB`);
    });
    const res = await invoke('download_and_install_update', { version: u.latestVersion });
    updateProgress(100);
    if (res.restarting) els.msg.textContent = t('A telepítő elindult, a ListStar most bezárul és újraindul.');
    else {
      updBusy = false;
      updateShow({ title: t('Új verzió érhető el'), msg: t('A telepítő megnyílt ({0}). Fejezd be a telepítést, majd indítsd újra a ListStart.', res.path) });
    }
  } catch (e) {
    updBusy = false;
    updateShow({ title: t('Új verzió érhető el'), msg: t('A frissítés nem sikerült: {0}', String(e)), install: true });
    updateProgress(null);
  } finally { unlisten?.(); }
}

// ───────────────────────── boot ─────────────────────────

/** The app was opened by tapping a notification: show its list. */
async function openTapped() {
  const v = await takeOpened();
  if (!v) return;
  const to = v.startsWith('view:') ? v : 'list:' + v;
  if (to.startsWith('list:') && !lib.lists.has(v)) return;
  view.closeDetail();
  go(to);
}

async function boot() {
  try { S.settings = await invoke('get_settings'); }
  catch (e) { S.settings = { theme: 'dark', targets: [] }; toast(String(e), 'err'); }
  S.settings.ui_state ||= {};
  S.settings.targets ||= [];
  initUiState(S.settings.ui_state, debounce(() => saveSettings(), 300));
  applyLang();
  applyTheme();
  if (zoomNow() !== 1) applyZoom();
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { if (S.settings.theme === 'system') { applyTheme(); renderAll(); } });
  S.listsDir = await invoke('lists_dir').catch(() => '');
  splitter(document.getElementById('side-split'), document.getElementById('sidebar'), { min: 180, max: 640, key: 'ls.sideW' });
  initReminders(() => S.settings);
  onSaved(() => { syncAfterSave(); applySoon(); });
  onLibrary((what) => { if (what === 'library') fixView(); renderSoon(); applySoon(); });
  if (isMobile) document.body.classList.add('show-list');
  S.view = S.settings.last_view || '';
  await reload();
  fixView();
  renderAll();
  if (!isMobile) startDonationTimer();
  loadSyncInfo();
  await openTapped();

  // lists changed by other programs (or a cloud client): reload on focus
  let lastFocus = 0;
  const refresh = async () => {
    if (Date.now() - lastFocus < 1000) return;
    lastFocus = Date.now();
    await reload();
    await openTapped();
  };
  window.addEventListener('focus', refresh);

  // save everything before the window closes
  const win = window.__TAURI__?.window?.getCurrentWindow?.();
  if (!isMobile) win?.onCloseRequested(async (e) => {
    if (!unsaved()) return;
    e.preventDefault();
    if (!(await flush())) {
      const res = await modal({ title: t('Mentés sikertelen'), body: h('div.desc', t('Néhány lista nem menthető. Kilépsz mentés nélkül?')),
        buttons: [{ label: t('Mégse'), value: false }, { label: t('Kilépés mentés nélkül'), value: true, danger: true }] });
      if (!res) return;
    }
    await saveSettings();
    win.destroy();
  });

  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey) {
      const k = e.key, c = e.code;
      const dir = (k === '+' || k === '=' || c === 'NumpadAdd') ? 1 : (k === '-' || c === 'NumpadSubtract') ? -1 : (k === '0' || c === 'Numpad0') ? 0 : null;
      if (dir !== null) { e.preventDefault(); zoomStep(dir); return; }
    }
    if (document.querySelector('.overlay')) return;
    const l = curList();
    const key = e.key.toLowerCase();
    if (e.key === 'F1') { e.preventDefault(); aboutDlg(); }
    else if (e.key === 'F5') { e.preventDefault(); syncNow(); }
    else if (e.key === 'F2' && l) { e.preventDefault(); rename(l.rel, false); }
    else if (mod && e.shiftKey && key === 'n') { e.preventDefault(); newFolder(l ? dirOf(l.rel) : ''); }
    else if (mod && key === 'n') { e.preventDefault(); newList(l ? dirOf(l.rel) : ''); }
    else if (mod && key === 'f') { e.preventDefault(); sidebar.focusSearch(); }
    else if (mod && key === 'e') { e.preventDefault(); view.focusAdd(); }
    else if (mod && key === 's') { e.preventDefault(); flush(); }
    else if (mod && key === ',') { e.preventDefault(); settingsDlg(); }
    else if (e.key === 'Escape' && !e.target.closest?.('input, textarea')) view.closeDetail();
  });
  let wheelSum = 0, wheelLast = 0, wheelAt = 0;
  addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const now = Date.now();
    if (now - wheelLast > 400) wheelSum = 0;
    wheelLast = now;
    wheelSum += e.deltaY;
    if (Math.abs(wheelSum) < 40 || now - wheelAt < 120) return;
    wheelAt = now;
    zoomStep(wheelSum < 0 ? 1 : -1);
    wheelSum = 0;
  }, { passive: false });
  document.addEventListener('contextmenu', (e) => {
    if (e.defaultPrevented || isMobile) return; // phones have their own text selection menu
    e.preventDefault();
    editMenu(e);
  });
  document.addEventListener('dragstart', (e) => { if (!e.target.closest?.('[draggable="true"]')) e.preventDefault(); });
  // a file dropped into the window must not replace the page
  for (const ev of ['dragover', 'drop']) document.addEventListener(ev, (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });

  if (isMobile) {
    if (/android/i.test(navigator.userAgent)) watchBack();
    window.addEventListener('resize', debounce(() => renderToolbar(), 100));
    document.addEventListener('visibilitychange', async () => {
      if (!document.hidden) { await refresh(); if (S.view === 'view:here') locateQuietly().then(renderSoon); return; }
      // the system may end an app in the background without a word: save when it is left
      await flush();
      await applyPlan();
      await saveSettings();
    });
  }
  applyPlan(true);
  startAutoSync();
  if (S.settings.sync_on_start !== false && S.settings.targets.some((x) => x.enabled)) setTimeout(() => { lastAuto = Date.now(); syncer.syncAll(); }, 1500);
  if (!isMobile && S.settings.update_check !== false) setTimeout(() => checkForAppUpdate({ silent: true }), 4000);
}

boot();
