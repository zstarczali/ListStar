// ListStar – the left pane: search, smart views, starred lists, folders and lists.

import { h, icon, contextMenu, uiGet, uiSet, debounce, isMobile } from './util.js';
import { t } from './i18n.js';
import { lib, dirOf, nameOf, titleOf, setStar, setColor } from './store.js';
import { openTasks } from './tasks.js';
import { VIEWS, viewCount } from './view.js';

export const COLORS = () => [['red', t('Piros')], ['orange', t('Narancs')], ['yellow', t('Sárga')], ['green', t('Zöld')], ['blue', t('Kék')], ['purple', t('Lila')], ['gray', t('Szürke')]];

/** ctx: { settings, saveLater, go(view), current(), search(q), newList(dir), newFolder(dir), rename(rel, isDir), remove(rel, isDir), move(rel, dir), moveDlg(rel, isDir), listMenu(l), reveal(rel) } */
export function createSidebar(ctx) {
  const el = document.getElementById('sidebar');
  let closed = new Set();
  try { closed = new Set(JSON.parse(uiGet('ls.closed') || '[]')); } catch { /* none */ }
  const saveClosed = () => uiSet('ls.closed', JSON.stringify([...closed]));
  const search = h('input.inp.side-search', { type: 'search', spellcheck: 'false' });
  const run = debounce(() => ctx.search(search.value.trim()), 200);
  search.addEventListener('input', () => (search.value.trim() ? run() : ctx.search('')));
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { search.value = ''; ctx.search(''); }
    if (e.key === 'Enter') { ctx.search(search.value.trim(), true); }
  });
  const nav = h('div.side-nav');
  const head = h('div.side-head');
  const body = h('div.side-tree');
  el.replaceChildren(h('div.side-filter', search), nav, head, body);

  let dragRel = null;
  const dropOn = (row, dir) => {
    row.addEventListener('dragover', (e) => {
      if (!dragRel || dragRel === dir || (dir + '/').startsWith(dragRel + '/') || dirOf(dragRel) === dir) return;
      e.preventDefault(); e.stopPropagation();
      row.classList.add('drop');
    });
    row.addEventListener('dragleave', (e) => { if (!row.contains(e.relatedTarget)) row.classList.remove('drop'); });
    row.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); row.classList.remove('drop'); const from = dragRel; dragRel = null; if (from) ctx.move(from, dir); });
  };
  dropOn(body, '');
  const dragSrc = (rel) => ({ dragstart: (e) => { dragRel = rel; e.dataTransfer.setData('text/plain', rel); }, dragend: () => { dragRel = null; } });

  const more = (menu) => (isMobile ? h('button.icon-btn.row-more', { title: t('Továbbiak'), on: { click: (e) => { e.stopPropagation(); contextMenu(e, menu()); } } }, icon('more')) : null);

  function listRow(l, lvl, where) {
    const n = openTasks(l.doc).length;
    const color = lib.colors[l.rel];
    const menu = () => ctx.listMenu(l);
    return h('div.trow.tnote' + (ctx.current() === 'list:' + l.rel && !ctx.query() ? '.sel' : ''), {
      style: { '--lvl': lvl }, title: l.rel, draggable: isMobile ? null : 'true', dataset: color ? { color } : {},
      on: { click: () => ctx.go('list:' + l.rel), contextmenu: (e) => contextMenu(e, menu()), ...dragSrc(l.rel) },
    }, h('span.tsp'), icon('list'), h('span.nm', titleOf(l)), where && dirOf(l.rel) ? h('span.where', dirOf(l.rel)) : null,
    lib.places.links[l.rel] ? icon('pin', 'mini') : null, h('span.cnt', n ? String(n) : ''), more(menu));
  }

  function draw() {
    search.placeholder = t('Keresés a feladatokban… (Ctrl+F)');
    nav.replaceChildren(...Object.entries(VIEWS).filter(([id]) => id !== 'here' || Object.keys(lib.places.places).length).map(([id, v]) => {
      const n = viewCount(id);
      return h('div.nav-item' + (ctx.current() === 'view:' + id && !ctx.query() ? '.active' : ''), { dataset: { v: id }, on: { click: () => ctx.go('view:' + id) } }, icon(v.icon), v.name(), n ? h('span.count', String(n)) : null);
    }));
    const curDir = ctx.current().startsWith('list:') ? dirOf(ctx.current().slice(5)) : '';
    head.replaceChildren(h('span.side-title', t('Listák')), h('span.grow'),
      h('button.icon-btn', { title: t('Új lista (Ctrl+N)'), on: { click: () => ctx.newList(isMobile ? '' : curDir) } }, icon('newList')),
      h('button.icon-btn', { title: t('Új mappa (Ctrl+Shift+N)'), on: { click: () => ctx.newFolder(isMobile ? '' : curDir) } }, icon('newFolder')));

    const cmp = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
    const dirs = new Map(), lists = new Map();
    for (const d of lib.dirs) dirs.set(dirOf(d), [...(dirs.get(dirOf(d)) || []), d]);
    for (const l of lib.lists.values()) lists.set(dirOf(l.rel), [...(lists.get(dirOf(l.rel)) || []), l]);
    const rows = [];
    const starred = [...lib.lists.values()].filter((l) => lib.stars.has(l.rel)).sort((a, b) => cmp(titleOf(a), titleOf(b)));
    if (starred.length) {
      rows.push(h('div.trow.tdir.tstar-head', { style: { '--lvl': 0 } }, h('span.tsp'), icon('star'), h('span.nm', t('Csillagozott'))));
      rows.push(...starred.map((l) => listRow(l, 1, true)), h('div.tstar-sep'));
    }
    const openIn = (dir) => (lists.get(dir) || []).reduce((n, l) => n + openTasks(l.doc).length, 0) + (dirs.get(dir) || []).reduce((n, d) => n + openIn(d), 0);
    const tree = (dir, lvl) => {
      for (const d of (dirs.get(dir) || []).sort((a, b) => cmp(nameOf(a), nameOf(b)))) {
        const open = !closed.has(d);
        const menu = () => [
          { label: t('Új lista itt'), icon: 'newList', action: () => ctx.newList(d) },
          { label: t('Új mappa itt'), icon: 'newFolder', action: () => ctx.newFolder(d) },
          '-',
          { label: t('Átnevezés…'), icon: 'rename', action: () => ctx.rename(d, true) },
          { label: t('Áthelyezés…'), icon: 'move', action: () => ctx.moveDlg(d, true) },
          isMobile ? null : { label: t('Megjelenítés a mappában'), icon: 'folderOpen', action: () => ctx.reveal(d) },
          '-',
          { label: t('Törlés (lomtárba)'), icon: 'trash', danger: true, action: () => ctx.remove(d, true) },
        ];
        const n = openIn(d);
        const row = h('div.trow.tdir' + (open ? '.open' : ''), {
          style: { '--lvl': lvl }, title: d, draggable: isMobile ? null : 'true',
          on: { click: () => { if (open) closed.add(d); else closed.delete(d); saveClosed(); draw(); }, contextmenu: (e) => contextMenu(e, menu()), ...dragSrc(d) },
        }, icon('chev', 'chev'), icon(open ? 'folderOpen' : 'folder'), h('span.nm', nameOf(d)), h('span.cnt', n ? String(n) : ''), more(menu));
        dropOn(row, d);
        rows.push(row);
        if (open) tree(d, lvl + 1);
      }
      for (const l of (lists.get(dir) || []).sort((a, b) => cmp(titleOf(a), titleOf(b)))) rows.push(listRow(l, lvl));
    };
    tree('', 0);
    if (!lib.lists.size && !lib.dirs.length) rows.push(h('div.empty-small', t('Még nincs lista. Hozz létre egyet a fenti gombbal.')));
    const top = body.scrollTop;
    body.replaceChildren(...rows);
    body.scrollTop = top;
  }

  return {
    draw,
    focusSearch: () => { search.focus(); search.select(); },
    clearSearch: () => { search.value = ''; },
    reveal: (rel) => { let d = dirOf(rel), ch = false; while (d) { if (closed.delete(d)) ch = true; d = dirOf(d); } if (ch) saveClosed(); },
  };
}

/** Star and colour entries of a list's menu. */
export const markItems = (l) => [
  lib.stars.has(l.rel) ? { label: t('Csillag levétele'), icon: 'star', action: () => setStar(l.rel, false) } : { label: t('Csillagozás'), icon: 'star', action: () => setStar(l.rel, true) },
  { swatches: COLORS(), value: lib.colors[l.rel] || '', none: t('Nincs szín'), pick: (c) => setColor(l.rel, c) },
];
