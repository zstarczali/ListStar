// ListStar – the main pane: the tasks of a list or of a smart view, typing new
// ones, and the detail panel of a task.

import { h, icon, toast, contextMenu, isMobile, modal } from './util.js';
import { t } from './i18n.js';
import { lib, touch, titleOf, setStar, dirOf, changed } from './store.js';
import {
  newTask, walk, findTask, openTasks, doneTasks, isTask, isHeading, headingText, addTask, setDone, SORTS, parseQuick, splitLines,
  today, addDays, dayLabel, repeatLabel, REPEATS, parseDate,
} from './tasks.js';
import { ensurePermissions, listPlacesDlg, nearby, farText, pos, locateQuietly } from './reminders.js';

export const VIEWS = {
  today: { icon: 'today', name: () => t('Ma'), empty: () => t('Mára nincs több teendő.') },
  planned: { icon: 'calendar', name: () => t('Tervezett'), empty: () => t('Nincs határidős feladat.') },
  important: { icon: 'star', name: () => t('Fontos'), empty: () => t('Nincs fontosnak jelölt feladat.') },
  here: { icon: 'pin', name: () => t('Helyek'), empty: () => t('Egyik helyhez sem tartozik nyitott lista. Egy lista gombostű gombjával rendelheted boltokhoz, helyekhez.') },
  all: { icon: 'inbox', name: () => t('Minden nyitott'), empty: () => t('Minden kész!') },
};

const allLists = () => [...lib.lists.values()].sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));

/** Open tasks (subtasks with a date of their own too) with their list. */
function collect(want) {
  const out = [];
  for (const l of allLists()) walk(l.doc, (x, _s, parent) => { if (!x.done && !parent?.done && want(x, parent)) out.push({ l, x }); });
  return out;
}
const dueOf = (x) => x.due || x.remind.slice(0, 10);

/** Groups of a smart view: [{ head, cls, items: [{ l, x }] }] */
export function viewGroups(id) {
  const now = today();
  if (id === 'today' || id === 'planned') {
    const items = collect((x) => { const d = dueOf(x); return d && (id === 'planned' || d <= now); }).sort((a, b) => SORTS.due({ ...a.x, due: dueOf(a.x) }, { ...b.x, due: dueOf(b.x) }));
    const groups = new Map();
    for (const it of items) {
      const d = dueOf(it.x);
      const k = d < now ? t('Lejárt') : d < addDays(now, 7) ? dayLabel(d) : t('Később');
      if (!groups.has(k)) groups.set(k, { head: k, cls: d < now ? 'late' : '', items: [] });
      groups.get(k).items.push(it);
    }
    return [...groups.values()];
  }
  if (id === 'important') return [{ head: '', items: collect((x) => x.prio === 'high').sort((a, b) => SORTS.due(a.x, b.x)) }].filter((g) => g.items.length);
  if (id === 'here') {
    return Object.entries(lib.places.places)
      .map(([pid, p]) => ({ p, here: nearby(p), items: allLists().filter((l) => lib.places.links[l.rel]?.places.includes(pid)).flatMap((l) => openTasks(l.doc).map((x) => ({ l, x }))) }))
      .filter((g) => g.items.length)
      .sort((a, b) => b.here - a.here || a.p.name.localeCompare(b.p.name))
      .map((g) => ({ head: g.p.name, cls: g.here ? 'here' : '', sub: g.here ? t('itt vagy') : farText(g.p), items: g.items }));
  }
  return allLists().map((l) => ({ head: titleOf(l), list: l, items: openTasks(l.doc).map((x) => ({ l, x })) })).filter((g) => g.items.length);
}
export const viewCount = (id) => new Set(viewGroups(id).flatMap((g) => g.items.map((i) => i.x))).size;

/** Tasks whose title or note has every word of the query. */
export function searchGroups(q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (s) => { const v = s.toLowerCase(); return words.every((w) => v.includes(w)); };
  return allLists().map((l) => {
    const items = [];
    walk(l.doc, (x) => { if (hit(`${x.title}\n${x.note}`)) items.push({ l, x }); });
    return { head: titleOf(l), list: l, items: items.sort((a, b) => a.x.done - b.x.done), name: hit(titleOf(l)) };
  }).filter((g) => g.items.length || g.name);
}

// ───────────────────────── view ─────────────────────────

/** ctx: { settings, saveLater, go(view), current(): view, listMenu(l), inbox(): Promise<list> } */
export function createView(ctx) {
  const el = document.getElementById('content');
  let sel = null; // { l, id } shown in the detail panel
  let doneOpen = false;
  let shown = '';
  const scroll = h('div.tasks');
  const panel = h('aside.detail');
  let addText = '';
  const input = h('input.inp.add-inp', { spellcheck: 'false', enterkeyhint: 'done', autocomplete: 'off' });
  const hint = h('div.add-hint');
  const addBtn = h('button.btn.primary.add-btn', { on: { mousedown: (e) => e.preventDefault(), click: () => add() } }, icon('plus'));
  const addBar = h('div.add-bar', h('div.add-row', input, addBtn), hint);

  const cur = () => { const v = ctx.current(); return v.startsWith('list:') ? lib.lists.get(v.slice(5)) || null : null; };
  const viewId = () => { const v = ctx.current(); return v.startsWith('view:') ? v.slice(5) : ''; };

  // ── adding ──
  const drawHint = () => {
    const q = parseQuick(input.value);
    hint.replaceChildren(
      q.due ? h('span.chip', icon('calendar'), dayLabel(q.due)) : null,
      q.remind ? h('span.chip', icon('bell'), q.remind.slice(11)) : null,
      q.prio ? h('span.chip.imp', icon('star'), t('Fontos')) : null);
    addBtn.disabled = !input.value.trim();
  };
  input.addEventListener('input', () => { addText = input.value; drawHint(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } if (e.key === 'Escape') input.blur(); });
  // a pasted shopping list becomes one task per line
  input.addEventListener('paste', (e) => {
    const lines = splitLines(e.clipboardData?.getData('text/plain') || '');
    if (lines.length < 2) return;
    e.preventDefault();
    addLines(lines, false);
    toast(t('{0} feladat hozzáadva', lines.length), 'ok', 2000);
  });

  async function add() {
    const line = input.value.trim();
    if (!line) return;
    input.value = addText = '';
    drawHint();
    await addLines([line], true);
    input.focus();
  }

  async function addLines(lines, quick, heading = null) {
    const l = cur() || (await ctx.inbox());
    if (!l || l.lossy) return;
    let remind = false;
    for (const line of lines) {
      const q = quick ? parseQuick(line) : { title: line, due: '', remind: '', prio: '' };
      const x = Object.assign(newTask(), q);
      if (viewId() === 'today' && !x.due) x.due = today();
      if (viewId() === 'important') x.prio = 'high';
      addTask(l.doc, x, heading);
      remind ||= !!x.remind;
    }
    touch(l);
    if (remind) ensurePermissions(false);
  }

  // ── changing ──
  function tick(l, x) {
    const next = setDone(l.doc, x._id, !x.done);
    touch(l);
    if (next) toast(t('Kész. Következő: {0}', dayLabel(next)), 'ok', 2500);
  }
  function star(l, x) { x.prio = x.prio === 'high' ? '' : 'high'; touch(l); }

  function remove(l, x) {
    const hit = findTask(l.doc, x._id);
    if (!hit) return;
    const at = hit.siblings.indexOf(x);
    hit.siblings.splice(at, 1);
    if (sel?.id === x._id) sel = null;
    touch(l);
    undo(t('Törölve: {0}', x.title), () => { hit.siblings.splice(Math.min(at, hit.siblings.length), 0, x); touch(l); });
  }

  function moveTo(l, x, target) {
    const hit = findTask(l.doc, x._id);
    if (!hit || target === l) return;
    hit.siblings.splice(hit.siblings.indexOf(x), 1);
    addTask(target.doc, { ...x, kind: 'task' });
    if (sel?.id === x._id) sel = { l: target, id: x._id };
    touch(l);
    touch(target);
    toast(t('Áthelyezve ide: {0}', titleOf(target)), 'ok', 2000);
  }

  // ── a task ──
  function row(l, x, { where = false, drag = false, parent = null } = {}) {
    const subs = x.subs.length;
    const now = today();
    const late = !x.done && x.due && x.due < now;
    const meta = [
      where ? h('span.where', parent ? parent.title + ' · ' : '', titleOf(l)) : null,
      x.due ? h('span.due' + (late ? '.late' : x.due === now ? '.now' : ''), icon('calendar'), dayLabel(x.due)) : null,
      x.remind && !x.done ? h('span', { title: x.remind }, icon('bell'), (x.remind.slice(0, 10) === x.due ? '' : dayLabel(x.remind.slice(0, 10)) + ' ') + x.remind.slice(11)) : null,
      x.repeat ? h('span', icon('repeat'), repeatLabel(x.repeat)) : null,
      subs ? h('span', icon('checkSq'), `${x.subs.filter((s) => s.done).length}/${subs}`) : null,
      x.note ? h('span.note-line', icon('note'), x.note.split('\n')[0]) : null,
    ].filter(Boolean);
    const r = h('div.task' + (x.done ? '.done' : '') + (sel?.id === x._id ? '.sel' : '') + (x.prio ? '.p-' + x.prio : ''), { dataset: { id: x._id } },
      h('button.check', { role: 'checkbox', 'aria-checked': String(x.done), title: x.done ? t('Vissza a nyitottak közé') : t('Kész'), on: { click: (e) => { e.stopPropagation(); r.classList.toggle('done'); setTimeout(() => tick(l, x), 160); } } }, icon('check')),
      h('div.task-t', h('div.task-n', x.title || t('(névtelen)')), meta.length ? h('div.task-m', meta) : null),
      h('button.icon-btn.task-star' + (x.prio === 'high' ? '.on' : ''), { title: t('Fontos'), on: { click: (e) => { e.stopPropagation(); star(l, x); } } }, icon('star')),
      drag ? h('span.grip', { title: t('Húzd a sorrend módosításához'), on: { pointerdown: (e) => dragRow(e, l, x, r) } }, icon('grip')) : null);
    r.addEventListener('click', () => { sel = sel?.id === x._id && !isMobile ? null : { l, id: x._id }; draw(); });
    r.addEventListener('contextmenu', (e) => contextMenu(e, [
      { label: x.done ? t('Vissza a nyitottak közé') : t('Kész'), icon: 'check', action: () => tick(l, x) },
      { label: x.prio === 'high' ? t('Mégsem fontos') : t('Fontos'), icon: 'star', action: () => star(l, x) },
      '-',
      { label: t('Határidő: ma'), icon: 'today', action: () => { x.due = today(); touch(l); } },
      { label: t('Határidő: holnap'), icon: 'calendar', action: () => { x.due = addDays(today(), 1); touch(l); } },
      x.due ? { label: t('Határidő törlése'), icon: 'close', action: () => { x.due = ''; touch(l); } } : null,
      '-',
      where ? { label: t('Lista megnyitása'), icon: 'list', action: () => ctx.go('list:' + l.rel) } : null,
      { label: t('Törlés'), icon: 'trash', danger: true, action: () => remove(l, x) },
    ]));
    return r;
  }

  /** Reordering with the handle (mouse and touch). */
  function dragRow(e, l, x, r) {
    e.preventDefault();
    e.stopPropagation();
    const y0 = e.clientY;
    let target = null, after = false;
    r.classList.add('dragging');
    const rows = () => [...scroll.querySelectorAll('.sortable')].filter((k) => k !== r);
    const clear = () => scroll.querySelectorAll('.drop-a,.drop-b').forEach((k) => k.classList.remove('drop-a', 'drop-b'));
    const move = (ev) => {
      ev.preventDefault();
      r.style.transform = `translateY(${ev.clientY - y0}px)`;
      const box = scroll.getBoundingClientRect();
      if (ev.clientY < box.top + 40) scroll.scrollTop -= 8; else if (ev.clientY > box.bottom - 40) scroll.scrollTop += 8;
      clear();
      target = null;
      for (const k of rows()) {
        const b = k.getBoundingClientRect();
        if (ev.clientY >= b.top && ev.clientY < b.bottom) { target = k; after = k.classList.contains('t-head') || ev.clientY > b.top + b.height / 2; }
      }
      target?.classList.add(after ? 'drop-a' : 'drop-b');
    };
    const up = (ev) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      clear();
      r.classList.remove('dragging');
      r.style.transform = '';
      if (!target || ev.type === 'pointercancel') return;
      const b = l.doc.blocks;
      const to = target.classList.contains('t-head') ? b[+target.dataset.at] : b.find((k) => k._id === +target.dataset.id);
      b.splice(b.indexOf(x), 1);
      b.splice(b.indexOf(to) + (after ? 1 : 0), 0, x);
      touch(l);
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  // ── the list ──
  function listRows(l) {
    const s = ctx.settings();
    const out = [];
    const sort = SORTS[s.task_sort];
    const b = l.doc.blocks;
    if (sort) out.push(...openTasks(l.doc).sort(sort).map((x) => row(l, x)));
    else {
      b.forEach((x, i) => {
        if (isTask(x)) { if (!x.done) { const r = row(l, x, { drag: !l.lossy }); r.classList.add('sortable'); out.push(r); } }
        else if (isHeading(x)) {
          out.push(h('div.t-head.sortable', { dataset: { at: i }, on: { contextmenu: (e) => headMenu(e, l, x) } }, h('span', headingText(x)),
            h('button.icon-btn', { title: t('Feladat ebbe a szakaszba'), on: { click: () => addInto(l, x) } }, icon('plus')),
            h('button.icon-btn', { title: t('Továbbiak'), on: { click: (e) => headMenu(e, l, x) } }, icon('more'))));
        } else if (x.text.trim()) out.push(h('div.t-text', x.text));
      });
    }
    const done = doneTasks(l.doc);
    if (done.length && s.show_done !== false) {
      out.push(h('div.t-done' + (doneOpen ? '.open' : ''), { on: { click: () => { doneOpen = !doneOpen; draw(); } } }, icon('chev', 'chev'), h('span', t('Kész')), h('span.cnt', String(done.length)), h('span.grow'),
        doneOpen ? h('button.btn.sm', { on: { click: (e) => { e.stopPropagation(); clearDone(l); } } }, t('Készek törlése')) : null));
      if (doneOpen) out.push(...done.sort((a, c) => c.done_on.localeCompare(a.done_on)).map((x) => row(l, x)));
    }
    if (!out.length) out.push(h('div.empty', icon('list'), t('Üres lista. Írd be alul az első tételt.')));
    return out;
  }

  function clearDone(l) {
    const before = l.doc.blocks;
    const n = doneTasks(l.doc).length;
    l.doc.blocks = before.filter((x) => !isTask(x) || !x.done);
    touch(l);
    undo(t('{0} kész feladat törölve', n), () => {
      // what was added meanwhile stays
      const extra = l.doc.blocks.filter((x) => !before.includes(x));
      l.doc.blocks = [...before, ...extra];
      touch(l);
    });
  }

  async function ask(title, label, value = '') {
    const inp = h('input.inp', { value, spellcheck: 'false' });
    const v = await modal({ title, body: h('label.field', h('span', label), inp), buttons: [{ label: t('Mégse'), value: null }, { label: t('OK'), value: () => inp.value.trim(), primary: true }] });
    return v || null;
  }
  async function addInto(l, head) { const v = await ask(headingText(head), t('Új feladat')); if (v) addLines([v], true, head); }
  const headMenu = (e, l, x) => contextMenu(e, [
    { label: t('Átnevezés…'), icon: 'rename', action: async () => { const v = await ask(t('Szakasz átnevezése'), t('Név'), headingText(x)); if (v) { x.text = x.text.match(/^#+\s+/)[0] + v; touch(l); } } },
    { label: t('Szakasz törlése (a feladatok maradnak)'), icon: 'trash', danger: true, action: () => { l.doc.blocks.splice(l.doc.blocks.indexOf(x), 1); touch(l); } },
  ]);
  async function newSection(l) {
    const v = await ask(t('Új szakasz'), t('Név (pl. Tejtermék, Zöldség)'));
    if (!v) return;
    l.doc.blocks.push({ kind: 'text', text: '## ' + v });
    touch(l);
  }

  // ── detail ──
  function detail() {
    if (!sel) { panel.replaceChildren(); panel.classList.remove('on'); return; }
    const hit = lib.lists.has(sel.l.rel) && findTask(sel.l.doc, sel.id);
    if (!hit) { sel = null; detail(); return; }
    const { l, id } = sel;
    const x = hit.task;
    panel.classList.add('on');
    // a redraw while the user types would take the focus away
    if (panel.dataset.id === String(id) && panel.contains(document.activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
    panel.dataset.id = id;
    const ch = () => touch(l);
    const grow = (ta) => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 2 + 'px'; };
    const title = h('textarea.inp.d-title', { rows: 1, value: x.title, spellcheck: 'false', disabled: l.lossy || null });
    title.addEventListener('input', () => { x.title = title.value.replace(/\n/g, ' '); grow(title); ch(); });
    title.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); title.blur(); } });
    const note = h('textarea.inp.d-note', { rows: 3, value: x.note, placeholder: t('Megjegyzés'), spellcheck: 'false', disabled: l.lossy || null });
    note.addEventListener('input', () => { x.note = note.value; grow(note); ch(); });

    const subRow = (s, arr, lvl) => {
      const inp = h('input.inp.sub-inp', { value: s.title, spellcheck: 'false' });
      inp.addEventListener('input', () => { s.title = inp.value; ch(); });
      return [h('div.sub' + (s.done ? '.done' : ''), { style: { '--lvl': lvl } },
        h('button.check.sm', { on: { click: () => { setDone(l.doc, s._id, !s.done); ch(); } } }, icon('check')), inp,
        h('button.icon-btn', { title: t('Törlés'), on: { click: () => { arr.splice(arr.indexOf(s), 1); ch(); } } }, icon('close'))),
      ...s.subs.flatMap((k) => subRow(k, s.subs, lvl + 1))];
    };
    const subAdd = h('input.inp.sub-inp', { placeholder: t('Új részfeladat'), spellcheck: 'false', enterkeyhint: 'done' });
    const addSub = () => { const v = subAdd.value.trim(); if (!v) return; const s = newTask(v); delete s.kind; x.subs.push(s); ch(); subAdd.value = ''; subAdd.blur(); detail(); panel.querySelector('.sub-new input')?.focus(); };
    subAdd.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addSub(); } });

    const quick = (label, v) => h('button.btn.sm' + (x.due === v ? '.primary' : ''), { type: 'button', on: { click: () => { x.due = v; ch(); } } }, label);
    const due = h('input.inp', { type: 'date', value: x.due });
    due.addEventListener('change', () => { x.due = due.value; ch(); });
    const remind = h('input.inp', { type: 'datetime-local', value: x.remind.replace(' ', 'T') });
    remind.addEventListener('change', () => { x.remind = remind.value ? remind.value.slice(0, 16).replace('T', ' ') : ''; ch(); if (x.remind) ensurePermissions(false); });
    const pick = (opts, v, set) => { const s = h('select.inp', opts.map(([k, n]) => h('option', { value: k }, n))); s.value = v; s.addEventListener('change', () => set(s.value)); return s; };
    const reps = REPEATS();
    if (x.repeat && !reps.some(([r]) => r === x.repeat)) reps.push([x.repeat, repeatLabel(x.repeat)]);
    const f = (ic, label, ...kids) => h('div.d-field', h('span.d-l', icon(ic), label), ...kids);
    const nextWeek = () => { let d = addDays(today(), 1); while (parseDate(d).getDay() !== 1) d = addDays(d, 1); return d; };
    const top = !hit.parent;
    const clear = (fn) => h('button.icon-btn', { type: 'button', title: t('Törlés'), on: { click: () => { fn(); ch(); detail(); } } }, icon('close'));

    panel.replaceChildren(
      h('div.d-head', h('button.icon-btn', { title: t('Bezárás'), on: { click: () => { sel = null; draw(); } } }, icon(isMobile ? 'back' : 'close')),
        h('span.d-where', titleOf(l)), h('span.grow'),
        h('button.icon-btn.task-star' + (x.prio === 'high' ? '.on' : ''), { title: t('Fontos'), on: { click: () => star(l, x) } }, icon('star')),
        h('button.icon-btn', { title: t('Törlés'), on: { click: () => { remove(l, x); draw(); } } }, icon('trash'))),
      h('div.d-body',
        h('div.d-main' + (x.done ? '.done' : ''), h('button.check', { on: { click: () => tick(l, x) } }, icon('check')), title),
        h('div.subs', x.subs.flatMap((s) => subRow(s, x.subs, 0)), h('div.sub.sub-new', icon('plus'), subAdd)),
        f('calendar', t('Határidő'), h('div.btn-row', quick(t('Ma'), today()), quick(t('Holnap'), addDays(today(), 1)), quick(t('Jövő hét'), nextWeek())), h('div.d-in', due, x.due ? clear(() => { x.due = ''; }) : null)),
        f('bell', t('Emlékeztető'), h('div.d-in', remind, x.remind ? clear(() => { x.remind = ''; }) : null)),
        f('repeat', t('Ismétlődés'), pick(reps, x.repeat, (v) => { x.repeat = v; if (v && !x.due) x.due = today(); ch(); })),
        f('flag', t('Fontosság'), pick([['high', t('Fontos')], ['medium', t('Közepes')], ['', t('Átlagos')], ['low', t('Ráér')]], x.prio, (v) => { x.prio = v; ch(); })),
        top ? f('list', t('Lista'), pick(allLists().filter((k) => !k.lossy).map((k) => [k.rel, (dirOf(k.rel) ? dirOf(k.rel) + ' / ' : '') + titleOf(k)]), l.rel, (v) => moveTo(l, x, lib.lists.get(v)))) : null,
        f('note', t('Megjegyzés'), note)));
    requestAnimationFrame(() => { grow(title); grow(note); });
  }

  // ── drawing ──
  function head() {
    const l = cur();
    const id = viewId();
    if (l) {
      const linked = lib.places.links[l.rel]?.places.map((p) => lib.places.places[p]?.name).filter(Boolean) || [];
      const starred = lib.stars.has(l.rel);
      return h('div.v-head', { dataset: lib.colors[l.rel] ? { color: lib.colors[l.rel] } : {} },
        h('div.v-title', h('h1', titleOf(l)), h('div.v-sub', [dirOf(l.rel) || null, t('{0} nyitott', openTasks(l.doc).length), linked.length ? h('span.v-place', icon('pin'), linked.join(', ')) : null].filter(Boolean).flatMap((x, i) => (i ? [' · ', x] : [x])))),
        h('button.icon-btn' + (linked.length ? '.on' : ''), { title: t('Helyek: jelzés a boltban'), on: { click: () => listPlacesDlg(l) } }, icon('pin')),
        h('button.icon-btn.v-star' + (starred ? '.on' : ''), { title: starred ? t('Csillag levétele') : t('Csillagozás'), on: { click: () => setStar(l.rel, !starred) } }, icon('star')),
        h('button.icon-btn', { title: t('Rendezés'), on: { click: sortMenu } }, icon('sortIc')),
        h('button.icon-btn', { title: t('Továbbiak'), on: { click: (e) => contextMenu(e, [{ label: t('Új szakasz…'), icon: 'heading', action: () => newSection(l) }, '-', ...ctx.listMenu(l)]) } }, icon('more')));
    }
    return h('div.v-head', h('div.v-title', h('h1', VIEWS[id]?.name() || '')));
  }

  function sortMenu(e) {
    const s = ctx.settings();
    const it = (k, label) => ({ label, icon: s.task_sort === k ? 'check' : null, action: () => { s.task_sort = k; ctx.saveLater(); draw(); } });
    contextMenu(e, [{ header: t('Rendezés') }, it('manual', t('Saját sorrend')), it('due', t('Határidő szerint')), it('prio', t('Fontosság szerint')), it('name', t('Név szerint')), '-',
      { label: t('Kész feladatok mutatása'), icon: s.show_done !== false ? 'check' : null, action: () => { s.show_done = s.show_done === false; ctx.saveLater(); draw(); } }]);
  }

  function groupRows(groups, empty, where) {
    if (!groups.length) return [h('div.empty', icon('check'), empty)];
    return groups.flatMap((g) => [
      g.head ? h('div.t-group' + (g.cls ? '.' + g.cls : ''), g.list ? h('a', { on: { click: () => ctx.go('list:' + g.list.rel) } }, g.head) : h('span', g.head), g.sub ? h('span.sub', g.sub) : null, h('span.cnt', String(g.items.length))) : null,
      ...g.items.map(({ l, x }) => row(l, x, { where: where && !g.list, parent: findTask(l.doc, x._id)?.parent })),
    ]);
  }

  function draw() {
    const v = ctx.current();
    const q = ctx.query();
    const key = q ? 'search' : v;
    const top = shown === key ? scroll.scrollTop : 0;
    if (shown !== key) { if (shown) { doneOpen = false; sel = null; } shown = key; if (!q && v === 'view:here') locateQuietly().then(() => { if (pos.now) changed('tasks'); }); }
    const l = cur();
    if (q) {
      const g = searchGroups(q);
      el.replaceChildren(h('div.v-main', h('div.v-head', h('div.v-title', h('h1', t('Keresés')), h('div.v-sub', q))), scroll), panel);
      scroll.replaceChildren(...groupRows(g, t('Nincs találat.'), true));
    } else if (!l && !viewId()) {
      el.replaceChildren(ctx.welcome());
      return;
    } else {
      input.placeholder = l ? t('Új feladat… (pl. „Tej holnap 17:30”)') : t('Új feladat ide: {0}', t('Teendők'));
      if (input.value !== addText) input.value = addText;
      const canAdd = l ? !l.lossy : ['today', 'important', 'all'].includes(viewId());
      const focus = document.activeElement === input;
      const banner = l?.lossy ? h('div.ed-conflict', icon('warnTri'), t('Ez a fájl nem UTF-8 szöveg, ezért nem módosítható.')) : null;
      // the input stays in the page: taking it out would close the keyboard of the phone
      if (!el.contains(scroll) || !el.querySelector('.v-main')) el.replaceChildren(h('div.v-main', h('div.v-top'), scroll, addBar), panel);
      const main = el.querySelector('.v-main');
      if (!main.contains(addBar) || !main.querySelector('.v-top')) main.replaceChildren(h('div.v-top'), scroll, addBar);
      main.querySelector('.v-top').replaceChildren(head(), banner);
      addBar.style.display = canAdd ? '' : 'none';
      scroll.replaceChildren(...(l ? listRows(l) : groupRows(viewGroups(viewId()), VIEWS[viewId()].empty(), true)).filter(Boolean));
      drawHint();
      if (focus && document.activeElement !== input) input.focus();
    }
    scroll.scrollTop = top;
    detail();
    document.body.classList.toggle('show-detail', !!sel);
  }

  return {
    draw,
    focusAdd: () => input.focus(),
    closeDetail: () => { if (!sel) return false; sel = null; draw(); return true; },
    hasDetail: () => !!sel,
  };
}

/** A toast with an "Undo" button. */
function undo(text, fn) {
  const box = document.getElementById('toasts');
  const el = h('div.toast.undo', h('span', text), h('button.btn.sm', { on: { click: () => { el.remove(); fn(); } } }, icon('undo'), t('Visszavonás')));
  for (const o of box.querySelectorAll('.undo')) o.remove();
  box.append(el);
  setTimeout(() => el.remove(), 7000);
}
