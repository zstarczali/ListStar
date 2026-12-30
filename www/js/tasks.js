// ListStar – what can be done with the tasks of a list: no DOM, no backend.
// The document ({ title, blocks }) comes from the backend (tasks.rs).

import { t, getLang } from './i18n.js';

let seq = 0;
export const newId = () => ++seq;
const pad = (n) => String(n).padStart(2, '0');

// ───────────────────────── dates ─────────────────────────

export const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** "2027-01-02" or "2027-01-02 17:30" in local time */
export const parseDate = (s) => { const m = String(s).match(/^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d))?/); return m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) : null; };
export const today = () => isoDate(new Date());
export const addDays = (iso, n) => { const d = parseDate(iso); d.setDate(d.getDate() + n); return isoDate(d); };

const WD = { hu: ['vasárnap', 'hétfő', 'kedd', 'szerda', 'csütörtök', 'péntek', 'szombat'], en: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] };

/** "ma", "holnap", "péntek", otherwise the date */
export function dayLabel(iso) {
  const now = today();
  if (iso === now) return t('Ma');
  if (iso === addDays(now, 1)) return t('Holnap');
  if (iso === addDays(now, -1)) return t('Tegnap');
  const d = parseDate(iso);
  if (!d) return iso;
  if (iso > now && iso < addDays(now, 7)) { const w = WD[getLang()][d.getDay()]; return w[0].toUpperCase() + w.slice(1); }
  const year = d.getFullYear() !== new Date().getFullYear();
  return getLang() === 'hu' ? `${year ? d.getFullYear() + '. ' : ''}${pad(d.getMonth() + 1)}. ${pad(d.getDate())}.`
    : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) });
}

// ───────────────────────── repeat ─────────────────────────

export const REPEATS = () => [['', t('Nem ismétlődik')], ['every day', t('Naponta')], ['every weekday', t('Hétköznap')], ['every week', t('Hetente')],
  ['every 2 weeks', t('Kéthetente')], ['every month', t('Havonta')], ['every 3 months', t('Negyedévente')], ['every year', t('Évente')]];

export function repeatLabel(rule) {
  const known = REPEATS().find(([r]) => r === rule);
  if (known) return known[1];
  const m = rule.match(/^every (\d+) (day|week|month|year)s$/);
  return m ? t({ day: '{0} naponta', week: '{0} hetente', month: '{0} havonta', year: '{0} évente' }[m[2]], m[1]) : rule;
}

function step(iso, rule, day) {
  const m = rule.match(/^every (?:(\d+) )?(day|weekday|week|month|year)s?$/);
  if (!m) return null;
  const n = +(m[1] || 1);
  if (m[2] === 'day') return addDays(iso, n);
  if (m[2] === 'week') return addDays(iso, 7 * n);
  if (m[2] === 'weekday') { let d = addDays(iso, 1); while ([0, 6].includes(parseDate(d).getDay())) d = addDays(d, 1); return d; }
  // the 31st stays the last day in a shorter month
  const d = parseDate(iso);
  const months = d.getFullYear() * 12 + d.getMonth() + (m[2] === 'year' ? 12 * n : n);
  const last = new Date(Math.floor(months / 12), (months % 12) + 1, 0).getDate();
  return isoDate(new Date(Math.floor(months / 12), months % 12, Math.min(day, last)));
}

/** The next occurrence after `iso` that is not in the past. */
export function nextDate(iso, rule, now = today()) {
  const day = parseDate(iso).getDate();
  let d = iso;
  for (let i = 0; i < 5000; i++) {
    d = step(d, rule, day);
    if (!d) return null;
    if (d > iso && d >= now) return d;
  }
  return null;
}

// ───────────────────────── documents ─────────────────────────

export const isTask = (b) => b.kind === 'task';
export const newTask = (title = '') => ({ kind: 'task', _id: newId(), title, done: false, due: '', remind: '', prio: '', repeat: '', done_on: '', note: '', subs: [] });

/** Every task with its subtasks: fn(task, siblings, parent) */
export function walk(doc, fn) {
  const go = (arr, parent) => { for (const x of arr) if (parent || isTask(x)) { fn(x, arr, parent); go(x.subs, x); } };
  go(doc.blocks, null);
}

export function findTask(doc, id) {
  let hit = null;
  walk(doc, (task, siblings, parent) => { if (task._id === id) hit = { task, siblings, parent }; });
  return hit;
}

export const openTasks = (doc) => doc.blocks.filter((b) => isTask(b) && !b.done);
export const doneTasks = (doc) => doc.blocks.filter((b) => isTask(b) && b.done);

/** Copy for the backend, without our ids. */
export const strip = (v) => JSON.parse(JSON.stringify(v, (k, x) => (k === '_id' ? undefined : x)));

/** Ids for a freshly loaded document: tasks known from the previous version keep theirs. */
export function carryIds(doc, old) {
  const go = (arr, prev) => {
    const pool = (prev || []).filter((x) => x._id && x.title !== undefined);
    const take = (x) => { const i = pool.findIndex((o) => o.title === x.title && o.done === x.done); const j = i >= 0 ? i : pool.findIndex((o) => o.title === x.title); return j >= 0 ? pool.splice(j, 1)[0] : null; };
    for (const x of arr) {
      if (x.kind === 'text') continue;
      const o = take(x);
      x._id = o?._id || newId();
      go(x.subs, o?.subs);
    }
  };
  go(doc.blocks, old?.blocks);
  return doc;
}

/** New tasks go after the last task (of a section: `heading` = its block). */
export function addTask(doc, task, heading = null) {
  const b = doc.blocks;
  let from = 0, to = b.length;
  if (heading) {
    from = b.indexOf(heading) + 1;
    const next = b.findIndex((x, i) => i >= from && isHeading(x));
    if (next >= 0) to = next;
  }
  let at = heading ? from : 0, any = false;
  for (let i = from; i < to; i++) if (isTask(b[i])) { at = i + 1; any = true; }
  if (!any && !heading) at = to;
  b.splice(at, 0, task);
  return task;
}

export const isHeading = (b) => b.kind === 'text' && /^#{1,6}\s+\S/.test(b.text);
export const headingText = (b) => b.text.replace(/^#+\s+/, '');

/**
 * Ticks a task off or back. A repeating one moves on to its next date and
 * leaves a finished copy behind. Returns the next date, or null.
 */
export function setDone(doc, id, done, now = today()) {
  const hit = findTask(doc, id);
  if (!hit) return null;
  const { task, siblings } = hit;
  if (done && task.repeat) {
    const from = task.due || (task.remind ? task.remind.slice(0, 10) : now);
    const next = nextDate(from, task.repeat, now);
    if (next) {
      const copy = { ...JSON.parse(JSON.stringify(task)), done: true, done_on: now, repeat: '', remind: '' };
      const fresh = (x) => { x._id = newId(); x.subs.forEach(fresh); };
      fresh(copy);
      siblings.splice(siblings.indexOf(task) + 1, 0, copy);
      if (task.remind) {
        const shift = Math.round((parseDate(next) - parseDate(from)) / 86400000);
        task.remind = addDays(task.remind.slice(0, 10), shift) + task.remind.slice(10);
      }
      if (task.due || !task.remind) task.due = next;
      const reopen = (x) => { x.done = false; x.done_on = ''; x.subs.forEach(reopen); };
      task.subs.forEach(reopen);
      return next;
    }
  }
  task.done = done;
  task.done_on = done ? now : '';
  return null;
}

const PRIO = { high: 0, medium: 1, '': 2, low: 3 };
const byTitle = (a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' });
export const SORTS = {
  due: (a, b) => (a.due || '9').localeCompare(b.due || '9') || PRIO[a.prio] - PRIO[b.prio],
  prio: (a, b) => PRIO[a.prio] - PRIO[b.prio] || (a.due || '9').localeCompare(b.due || '9'),
  name: byTitle,
};

// ───────────────────────── typing a task ─────────────────────────

/**
 * "Tej holnap 17:30 !" → title, due, remind, prio. Only the end of the line is
 * read, so words inside a sentence are left alone.
 */
export function parseQuick(line, now = new Date()) {
  let s = line.trim();
  const r = { title: '', due: '', remind: '', prio: '' };
  let m;
  if ((m = s.match(/^(.*\S)\s+!{1,3}$/))) { s = m[1]; r.prio = 'high'; }
  let time = '';
  if ((m = s.match(/^(.*\S)\s+(\d{1,2}):(\d\d)$/)) && +m[2] < 24 && +m[3] < 60) { time = `${pad(+m[2])}:${m[3]}`; s = m[1]; }
  const words = { ma: 0, today: 0, holnap: 1, tomorrow: 1, holnapután: 2 };
  if ((m = s.match(/^(.*\S)\s+(\S+)$/))) {
    const w = m[2].toLowerCase().replace(/[.,]$/, '');
    let day = null;
    if (w in words) day = words[w];
    else {
      for (const l of ['hu', 'en']) {
        const i = WD[l].findIndex((x) => x === w || (l === 'hu' && [x + 'en', x + 'ön', x + 'n', x + 'on', x + 'án'].includes(w)));
        if (i >= 0) day = (i - now.getDay() + 7) % 7 || 7;
      }
    }
    if (day !== null) { r.due = addDays(isoDate(now), day); s = m[1]; }
    else if (/^\d{4}-\d\d-\d\d$/.test(w) && isoDate(parseDate(w)) === w) { r.due = w; s = m[1]; }
  }
  if (time) {
    if (!r.due) r.due = `${pad(now.getHours())}:${pad(now.getMinutes())}` < time ? isoDate(now) : addDays(isoDate(now), 1);
    r.remind = `${r.due} ${time}`;
  }
  r.title = s;
  return r;
}

/** Lines pasted from anywhere: bullets and check boxes are dropped. */
export const splitLines = (text) => text.split(/\r?\n/).map((l) => l.replace(/^\s*(?:[-*+•]|\d+[.)])?\s*(?:\[[ xX]\]\s*)?/, '').trim()).filter(Boolean);

// ───────────────────────── places ─────────────────────────

/** Metres between two points. */
export function distance(a, b) {
  const rad = Math.PI / 180;
  const x = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, x)));
}

/** "47.4979, 19.0402", "47,4979 19,0402" or a map link → { lat, lon } */
export function parseCoords(s) {
  const n = '(-?\\d{1,3}\\.\\d+)';
  const m = s.match(new RegExp(`!3d${n}!4d${n}`)) || s.match(new RegExp(`@${n},${n}`)) || s.match(new RegExp(`${n}(?:\\s*[,;]\\s*|\\s+|%2C)${n}`))
    || s.match(/(-?\d{1,3},\d{3,})[;\s]+(-?\d{1,3},\d{3,})/);
  if (!m) return null;
  const [lat, lon] = [m[1], m[2]].map((x) => +x.replace(',', '.'));
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

// ───────────────────────── plan of the notifications ─────────────────────────

const stem = (rel) => rel.split('/').pop().replace(/\.md$/i, '');

/**
 * lists: [{ rel, doc }], places: { places, links }, opt: { notify, dueTime, atPlaces }
 * → { channel, dated, places } for the native side.
 */
export function buildPlan(lists, places, opt, now = new Date(), pos = null) {
  const plan = { channel: t('Emlékeztetők'), dated: [], places: [] };
  if (!opt.notify) return plan;
  const due = new Map();
  for (const l of lists) {
    walk(l.doc, (x, _s, parent) => {
      if (x.done || parent?.done) return;
      if (x.remind) {
        const at = parseDate(x.remind)?.getTime();
        if (at > now) plan.dated.push({ key: `r:${l.rel}:${x.title}:${x.remind}`, at, title: x.title, body: [stem(l.rel), x.note.split('\n')[0]].filter(Boolean).join('\n'), rel: l.rel });
      } else if (x.due && opt.dueTime) {
        if (parseDate(`${x.due} ${opt.dueTime}`) > now) due.set(x.due, [...(due.get(x.due) || []), { title: x.title, rel: l.rel }]);
      }
    });
  }
  for (const [day, items] of due) {
    plan.dated.push({
      key: `d:${day} ${opt.dueTime}`, at: parseDate(`${day} ${opt.dueTime}`).getTime(),
      title: items.length === 1 ? items[0].title : t('{0} feladat mára', items.length),
      body: items.length === 1 ? t('Ma esedékes') + ' · ' + stem(items[0].rel) : bodyOf(items.map((i) => i.title)),
      rel: 'view:today',
    });
  }
  plan.dated.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
  if (opt.atPlaces) {
    for (const [id, p] of Object.entries(places.places || {})) {
      const here = lists.filter((l) => places.links?.[l.rel]?.places.includes(id) && openTasks(l.doc).length);
      if (!here.length) continue;
      const titles = here.flatMap((l) => openTasks(l.doc).map((x) => x.title));
      plan.places.push({
        key: `p:${id}`, lat: p.lat, lon: p.lon, radius: p.radius,
        title: `${p.name}: ${here.length === 1 ? stem(here[0].rel) : t('{0} lista', here.length)} (${titles.length})`,
        body: bodyOf(titles), rel: here.length === 1 ? here[0].rel : 'view:here',
      });
    }
    // iOS watches at most 20 places: the nearest ones first
    if (pos) plan.places.sort((a, b) => distance(pos, a) - distance(pos, b));
  }
  return plan;
}
const bodyOf = (titles) => titles.slice(0, 12).map((x) => '• ' + x).join('\n') + (titles.length > 12 ? '\n' + t('… és még {0}', titles.length - 12) : '');
