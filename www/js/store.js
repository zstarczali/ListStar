// ListStar – the lists in memory, and saving them. The backend merges a save
// with whatever the sync or another program wrote into the file meanwhile.

import { invoke, toast } from './util.js';
import { t } from './i18n.js';
import { carryIds, strip } from './tasks.js';

export const lib = { dirs: [], lists: new Map(), stars: new Set(), colors: {}, places: { places: {}, links: {} } };

const onChange = new Set();
export const onLibrary = (fn) => onChange.add(fn);
export const changed = (what = 'data') => { for (const f of onChange) f(what); };

export const dirOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
export const nameOf = (rel) => rel.split('/').pop();
export const stemOf = (rel) => nameOf(rel).replace(/\.md$/i, '');
export const joinRel = (dir, name) => (dir ? `${dir}/${name}` : name);

/** Name of a list as shown: its heading keeps characters a file name cannot have. */
export const titleOf = (l) => {
  const s = stemOf(l.rel);
  const h = l.doc.title;
  return h && h.replace(/[<>:"/\\|?*]/g, '-').trim().replace(/\.+$/, '').trim().slice(0, 120) === s ? h : s;
};

/** Reads everything again; lists with unsaved changes keep them (the save merges). */
export async function reload() {
  let r;
  try { r = await invoke('load_library'); } catch (e) { toast(String(e), 'err'); return; }
  const next = new Map();
  for (const l of r.lists) {
    const old = lib.lists.get(l.rel);
    if (old && (old.dirty || old.saving)) { next.set(l.rel, old); continue; }
    if (old && old.base === l.base) { old.mtime = l.mtime; next.set(l.rel, old); continue; }
    carryIds(l.doc, old?.doc);
    next.set(l.rel, l);
  }
  for (const [rel, old] of lib.lists) if (!next.has(rel) && (old.dirty || old.saving)) next.set(rel, old);
  lib.lists = next;
  lib.dirs = r.dirs;
  lib.stars = new Set(r.stars);
  lib.colors = r.colors;
  lib.places = r.places;
  changed('library');
}

const timers = new Map();

/** Call after every change of `l.doc`. */
export function touch(l) {
  if (l.lossy) { toast(t('Ez a fájl nem UTF-8 szöveg, ezért nem módosítható.'), 'err'); return; }
  l.dirty = true;
  clearTimeout(timers.get(l));
  timers.set(l, setTimeout(() => save(l), 400));
  changed('tasks');
}

let afterSave = () => {};
export const onSaved = (fn) => { afterSave = fn; };

export async function save(l) {
  clearTimeout(timers.get(l));
  while (l.saving) await l.saving;
  if (!l.dirty) return true;
  l.dirty = false;
  const run = (async () => {
    try {
      const r = await invoke('save_list', { rel: l.rel, base: l.base, doc: strip(l.doc) });
      l.mtime = r.mtime;
      if (l.dirty) {
        // edited while saving: those edits grew out of the text we sent
        l.base = r.ours;
      } else {
        const merged = r.base !== r.ours;
        l.base = r.base;
        if (merged) { l.doc = carryIds(r.doc, l.doc); changed('library'); }
      }
      afterSave();
      return true;
    } catch (e) {
      l.dirty = true;
      toast(t('Mentés sikertelen: {0}', String(e)), 'err');
      return false;
    }
  })();
  l.saving = run;
  const ok = await run;
  l.saving = null;
  return ok;
}

/** Saves every changed list (before a sync, a rename, on exit). */
export async function flush() {
  let ok = true;
  for (const l of [...lib.lists.values()]) {
    while (l.saving) await l.saving;
    if (l.dirty && !(await save(l))) ok = false;
  }
  return ok;
}
export const unsaved = () => [...lib.lists.values()].some((l) => l.dirty || l.saving);

export async function setStar(rel, on) {
  try { lib.stars = new Set(await invoke('stars_set', { changes: [[rel, on]] })); changed('library'); afterSave(); } catch (e) { toast(String(e), 'err'); }
}
export async function setColor(rel, color) {
  try { lib.colors = await invoke('colors_set', { changes: [[rel, color]] }); changed('library'); afterSave(); } catch (e) { toast(String(e), 'err'); }
}
export async function setPlace(id, place) {
  try { lib.places = await invoke('place_set', { id, place }); changed('library'); afterSave(); return true; } catch (e) { toast(String(e), 'err'); return false; }
}
export async function linkPlaces(rel, ids) {
  try { lib.places = await invoke('place_link', { rel, ids }); changed('library'); afterSave(); } catch (e) { toast(String(e), 'err'); }
}
