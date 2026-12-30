// ListStar – notifications on Android / iOS (native side: plugins/reminders)
// and the places of the lists.

import { invoke, h, icon, toast, modal, confirmDlg, debounce, isMobile } from './util.js';
import { t } from './i18n.js';
import { lib, setPlace, linkPlaces, titleOf } from './store.js';
import { buildPlan, parseCoords, distance } from './tasks.js';

const native = (cmd, args) => invoke('plugin:reminders|' + cmd, args);

export const pos = { now: null, at: 0 };

// ───────────────────────── plan ─────────────────────────

let settings = () => ({});
let last = '';
export const initReminders = (getSettings) => { settings = getSettings; };

/** Hands the current reminders over to the system (only when they changed). */
export async function applyPlan(force = false) {
  if (!isMobile) return;
  const s = settings();
  const plan = buildPlan([...lib.lists.values()], lib.places, { notify: s.notify !== false, dueTime: s.notify_due_time || '', atPlaces: s.notify_places !== false }, new Date(), pos.now);
  const key = JSON.stringify(plan);
  if (!force && key === last) return;
  last = key;
  try {
    const r = await native('apply', { plan });
    if (r?.error) toast(t('A helyhez kötött emlékeztetők nem kapcsolhatók be: {0}', r.error), 'err');
  } catch (e) { last = ''; console.warn('reminders:', e); }
}
export const applySoon = debounce(() => applyPlan(), 1500);

/** The list or view of the notification that was tapped, or ''. */
export async function takeOpened() {
  if (!isMobile) return '';
  try { return (await native('take_opened'))?.rel || ''; } catch { return ''; }
}

export async function status() {
  try { return await native('status'); } catch (e) { console.warn('reminders:', e); return null; }
}

// ───────────────────────── permissions ─────────────────────────

const isAndroid = /android/i.test(navigator.userAgent);

/**
 * Asks for what reminders need: `place` = also the position. The user is told
 * why before the system asks. Returns true when everything is granted.
 */
export async function ensurePermissions(place) {
  if (!isMobile) return true;
  let st = await status();
  if (!st) return false;
  const refused = async (text) => {
    if (await confirmDlg(t('Engedély szükséges'), text, t('Beállítások megnyitása'))) native('open_settings').catch(() => {});
    return false;
  };
  if (st.notifications === 'prompt') st = await native('request', { kind: 'notifications' });
  if (st.notifications !== 'granted') return refused(t('Az értesítések le vannak tiltva. Engedélyezd őket a rendszer beállításaiban, hogy a ListStar emlékeztetni tudjon.'));
  if (!place) { applyPlan(true); return true; }
  if (!st.services) { toast(t('A helymeghatározás ki van kapcsolva a telefonon.'), 'err'); return false; }
  if (st.location === 'prompt') st = await native('request', { kind: 'location' });
  if (st.location !== 'granted') return refused(t('A helyhez kötött emlékeztetőhöz engedélyezd a pontos helyadatot a rendszer beállításaiban.'));
  if (st.background !== 'granted' && isAndroid) {
    if (!(await confirmDlg(t('Jelzés a boltban'), t('Hogy a telefon akkor is jelezzen, amikor a ListStar nincs megnyitva, a következő képernyőn válaszd a „Mindig engedélyezve” lehetőséget. A helyzetedet a rendszer figyeli; a ListStar nem gyűjti és nem küldi el.'), t('Tovább')))) return false;
    st = await native('request', { kind: 'background' });
    if (st.background !== 'granted') return refused(t('A háttérben is működő jelzéshez a helyadatnál a „Mindig engedélyezve” beállítás kell.'));
  }
  applyPlan(true);
  return true;
}

export async function locate() {
  if (!isMobile) return null;
  const r = await native('position');
  pos.now = { lat: r.lat, lon: r.lon, accuracy: r.accuracy || 0 };
  pos.at = Date.now();
  return pos.now;
}

/** The position for the "Places" view, without asking for permission. */
export async function locateQuietly() {
  if (!isMobile || Date.now() - pos.at < 60000 || !Object.keys(lib.places.places).length) return;
  const st = await status();
  if (st?.location === 'granted' && st.services) await locate().catch(() => {});
}

export const nearby = (p) => !!pos.now && distance(pos.now, p) <= p.radius + Math.min(pos.now.accuracy || 0, 150);
export const farText = (p) => { if (!pos.now) return ''; const m = distance(pos.now, p); return m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`; };

/** "Notifications" tab of Settings: what is allowed now. */
export function permissionBox() {
  const box = h('div.perm-list');
  const draw = async () => {
    const st = await status();
    if (!st) { box.replaceChildren(h('div.note', t('Az értesítések állapota nem kérdezhető le.'))); return; }
    const row = (label, state, place) => h('div.tg-signed', icon(state === 'granted' ? 'check' : 'warnTri'), h('span', label), h('span.grow'),
      state === 'granted' ? h('span.dim', t('engedélyezve')) : h('button.btn.sm', { type: 'button', on: { click: async () => { await ensurePermissions(place); draw(); } } }, t('Engedélyezés…')));
    box.replaceChildren(
      row(t('Értesítések'), st.notifications, false),
      row(t('Helyzet (jelzés a boltban)'), st.location === 'granted' && st.background === 'granted' && st.services ? 'granted' : 'no', true));
  };
  draw();
  return box;
}

// ───────────────────────── places ─────────────────────────

const RADII = [100, 150, 200, 300, 500, 1000];

/** New or existing place. Resolves to its id or null. */
export async function placeDlg(id = null) {
  const p = id ? lib.places.places[id] : { name: '', lat: null, lon: null, radius: 200 };
  const name = h('input.inp', { value: p.name, placeholder: t('pl. Lidl, munkahely'), spellcheck: 'false' });
  const coords = h('input.inp', { value: p.lat == null ? '' : `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`, placeholder: '47.497912, 19.040235', spellcheck: 'false' });
  const radius = h('select.inp', [...new Set([...RADII, p.radius])].sort((a, b) => a - b).map((r) => h('option', { value: r }, `${r} m`)));
  radius.value = String(p.radius);
  const info = h('span.note', t('Koordináták, vagy egy bemásolt Google Térkép-link.'));
  const here = isMobile ? h('button.btn', { type: 'button', on: { click: async () => {
    let st = await status();
    if (st?.location === 'prompt') st = await native('request', { kind: 'location' }).catch(() => st);
    info.className = 'note';
    info.textContent = t('Helymeghatározás…');
    try {
      const at = await locate();
      coords.value = `${at.lat.toFixed(6)}, ${at.lon.toFixed(6)}`;
      info.textContent = t('Pontosság: kb. {0} m', Math.round(at.accuracy));
    } catch (e) { info.className = 'note err'; info.textContent = st && !st.services ? t('A helymeghatározás ki van kapcsolva a telefonon.') : t('A helyzet nem állapítható meg: {0}', String(e)); }
  } } }, icon('pin'), t('Itt vagyok')) : null;
  const map = h('button.btn', { type: 'button', on: { click: () => {
    const c = parseCoords(coords.value);
    invoke('open_url', { url: c ? `https://www.google.com/maps/search/?api=1&query=${c.lat}%2C${c.lon}` : 'https://www.google.com/maps' }).catch((e) => toast(String(e), 'err'));
  } } }, icon('globe'), t('Térkép'));
  const ok = await modal({
    title: id ? t('Hely szerkesztése') : t('Új hely'),
    body: h('div.tg-dlg', h('label.field', h('span', t('Név')), name),
      h('div.field', h('span', t('Hol van?')), coords, h('div.btn-row', here, map), info),
      h('label.field', h('span', t('Jelzés ekkora körzetben')), radius, h('span.note', t('100 méter alatt a telefon helymeghatározása nem elég pontos.')))),
    buttons: [{ label: t('Mégse'), value: false }, { label: t('Mentés'), value: true, primary: true }],
  });
  if (!ok) return null;
  const c = parseCoords(coords.value);
  if (!name.value.trim() || !c) { toast(t('Add meg a hely nevét és a koordinátáit.'), 'err'); return null; }
  const key = id || 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  return (await setPlace(key, { name: name.value.trim(), ...c, radius: +radius.value })) ? key : null;
}

/** Which places belong to list `l`: arriving at one of them shows what is open. */
export async function listPlacesDlg(l) {
  const sel = new Set(lib.places.links[l.rel]?.places || []);
  const box = h('div.tg-list');
  const draw = () => {
    const all = Object.entries(lib.places.places).sort((a, b) => a[1].name.localeCompare(b[1].name));
    box.replaceChildren(
      ...all.map(([id, p]) => {
        const chk = h('input', { type: 'checkbox', checked: sel.has(id) });
        chk.addEventListener('change', () => { if (chk.checked) sel.add(id); else sel.delete(id); });
        return h('div.tg-item', h('label.chk.place-chk', chk, h('span.tg-text', h('b', p.name), h('span.dim', [`${p.radius} m`, farText(p)].filter(Boolean).join(' · ')))),
          h('button.icon-btn', { type: 'button', title: t('Szerkesztés'), on: { click: async () => { await placeDlg(id); draw(); } } }, icon('edit')),
          h('button.icon-btn', { type: 'button', title: t('Törlés'), on: { click: async () => {
            if (await confirmDlg(t('Hely törlése'), t('Törlöd a(z) „{0}” helyet minden listáról?', p.name), t('Törlés'), true)) { sel.delete(id); await setPlace(id, null); draw(); }
          } } }, icon('trash')));
      }),
      all.length ? null : h('div.empty-small', t('Még nincs hely. Vedd fel például a boltot, ahol vásárolni szoktál.')),
      h('div', h('button.btn', { type: 'button', on: { click: async () => { const id = await placeDlg(); if (id) sel.add(id); draw(); } } }, icon('plus'), t('Új hely…'))));
  };
  draw();
  const ok = await modal({
    title: t('Helyek – {0}', titleOf(l)),
    body: h('div.tg-dlg', h('div.desc', isMobile ? t('Ha odaérsz egy kijelölt helyre, a telefon értesítést küld a lista nyitott tételeivel.')
      : t('A telefonod értesítést küld a lista nyitott tételeivel, ha odaérsz egy kijelölt helyre (Android és iOS).')), box),
    buttons: [{ label: t('Mégse'), value: false }, { label: t('Mentés'), value: true, primary: true }],
  });
  if (!ok) return;
  await linkPlaces(l.rel, [...sel]);
  if (sel.size) await ensurePermissions(true);
}
