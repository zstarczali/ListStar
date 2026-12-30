//! The text of a list ↔ its tasks, and the three-way merge of two versions.
//!
//! A list is an ordinary Markdown file, so any editor can open it:
//!
//! ```text
//! # Shopping
//!
//! ## Dairy
//! - [ ] Milk ⏫ 📅 2027-01-02
//!   the blue one
//!   - [ ] lactose free
//! - [x] Butter ✅ 2026-12-30
//! ```
//!
//! The marks are those of the Obsidian Tasks plugin: 📅 due date, ⏫ 🔼 🔽
//! priority, 🔁 repeat, ✅ completion date; ⏰ date and time is the reminder.
//! Lines that are not tasks (headings, text) stay where they are.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Task {
    pub title: String,
    pub done: bool,
    /// "2027-01-02" or ""
    pub due: String,
    /// "2027-01-02 17:30" or ""
    pub remind: String,
    /// "high" | "medium" | "low" | ""
    pub prio: String,
    /// "every week", "every 2 days"… or ""
    pub repeat: String,
    /// Completion date or ""
    pub done_on: String,
    /// Free text under the task
    pub note: String,
    pub subs: Vec<Task>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Block {
    Task(Task),
    /// A line that is not a task: heading, text, empty line
    Text { text: String },
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Doc {
    /// The `# ` heading on top, if there is one
    pub title: String,
    pub blocks: Vec<Block>,
}

// ───────────────────────── parse ─────────────────────────

/// Width of the leading white space (a tab counts as 4) and the rest.
fn indent(line: &str) -> (usize, &str) {
    let mut w = 0;
    for (i, c) in line.char_indices() {
        match c {
            ' ' => w += 1,
            '\t' => w += 4,
            _ => return (w, &line[i..]),
        }
    }
    (w, "")
}

/// `- [ ] text` → (done, text)
fn checkbox(s: &str) -> Option<(bool, &str)> {
    let r = s.strip_prefix(['-', '*', '+'])?;
    let r = r.strip_prefix([' ', '\t'])?.trim_start();
    let (done, r) = if let Some(r) = r.strip_prefix("[ ]") {
        (false, r)
    } else {
        (true, r.strip_prefix("[x]").or_else(|| r.strip_prefix("[X]"))?)
    };
    if r.is_empty() || r.starts_with([' ', '\t']) { Some((done, r.trim())) } else { None }
}

pub fn is_date(s: &str) -> bool {
    s.len() == 10 && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

pub fn is_datetime(s: &str) -> bool {
    s.len() == 16 && chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").is_ok()
}

/// The repeat rule at the start of `s`: (rule, length in bytes).
fn repeat_rule(s: &str) -> Option<(String, usize)> {
    let mut words = vec![];
    let mut end = 0;
    for w in s.split(' ').take(3) {
        words.push(w);
        end += w.len() + usize::from(words.len() > 1);
        if words[0] != "every" {
            return None;
        }
        let ok = match words.len() {
            2 => matches!(w, "day" | "weekday" | "week" | "month" | "year"),
            3 => words[1].parse::<u32>().is_ok_and(|n| (1..=999).contains(&n)) && matches!(w, "days" | "weeks" | "months" | "years"),
            _ => false,
        };
        if ok {
            return Some((words.join(" "), end));
        }
    }
    None
}

/// Takes the marks out of a task line; what is not understood stays in the title.
fn parse_title(raw: &str, t: &mut Task) {
    let mut out = String::new();
    let mut rest = raw;
    while let Some(c) = rest.chars().next() {
        let after = rest[c.len_utf8()..].trim_start_matches('\u{fe0f}');
        let val = after.trim_start();
        let head = |n: usize| val.get(..n).unwrap_or("");
        let next = match c {
            '⏫' | '🔺' => { t.prio = "high".into(); Some(after) }
            '🔼' => { t.prio = "medium".into(); Some(after) }
            '🔽' | '⏬' => { t.prio = "low".into(); Some(after) }
            '📅' if is_date(head(10)) => { t.due = head(10).into(); Some(&val[10..]) }
            '✅' if is_date(head(10)) => { t.done_on = head(10).into(); Some(&val[10..]) }
            '⏰' if is_datetime(head(16)) => { t.remind = head(16).into(); Some(&val[16..]) }
            '🔁' => repeat_rule(val).map(|(rule, n)| { t.repeat = rule; &val[n..] }),
            _ => None,
        };
        match next {
            Some(n) => {
                rest = n.trim_start();
                if !out.is_empty() && !out.ends_with(' ') { out.push(' '); }
            }
            None => {
                out.push(c);
                rest = &rest[c.len_utf8()..];
            }
        }
    }
    t.title = out.trim().to_string();
}

pub fn parse(text: &str) -> Doc {
    let text = text.replace("\r\n", "\n");
    let mut lines: Vec<&str> = text.split('\n').collect();
    while lines.last().is_some_and(|l| l.trim().is_empty()) {
        lines.pop();
    }
    let mut doc = Doc::default();
    let mut i = lines.iter().position(|l| !l.trim().is_empty()).unwrap_or(lines.len());
    if let Some(t) = lines.get(i).and_then(|l| l.strip_prefix("# ")) {
        doc.title = t.trim().to_string();
        i += 1;
        while i < lines.len() && lines[i].trim().is_empty() {
            i += 1;
        }
    } else {
        i = 0;
    }

    // the open tasks from the top level down: (indent, task)
    let mut stack: Vec<(usize, Task)> = vec![];
    fn close(stack: &mut Vec<(usize, Task)>, doc: &mut Doc, down_to: usize) {
        while stack.last().is_some_and(|(w, _)| *w >= down_to) {
            let (_, t) = stack.pop().unwrap();
            match stack.last_mut() {
                Some((_, p)) => p.subs.push(t),
                None => doc.blocks.push(Block::Task(t)),
            }
        }
    }
    let mut fence = false;
    while i < lines.len() {
        let line = lines[i];
        let (w, s) = indent(line);
        if !fence {
            if let Some((done, raw)) = checkbox(s) {
                close(&mut stack, &mut doc, w);
                let mut t = Task { done, ..Default::default() };
                parse_title(raw, &mut t);
                stack.push((w, t));
                i += 1;
                continue;
            }
        }
        // text indented under a task is its note; an empty line belongs to it when more follows
        let in_task = stack.last().is_some_and(|(tw, _)| {
            if s.is_empty() {
                lines[i + 1..].iter().find(|l| !l.trim().is_empty()).is_some_and(|n| {
                    let (nw, ns) = indent(n);
                    nw > *tw && checkbox(ns).is_none()
                })
            } else {
                w > *tw
            }
        });
        if in_task {
            let (tw, t) = stack.last_mut().unwrap();
            if !t.note.is_empty() || !s.is_empty() {
                if !t.note.is_empty() { t.note.push('\n'); }
                let s = if s.starts_with("\\") && checkbox(&s[1..]).is_some() { &s[1..] } else { s };
                t.note.push_str(&" ".repeat(w.saturating_sub(*tw + 2)));
                t.note.push_str(s);
            }
        } else {
            close(&mut stack, &mut doc, 0);
            if s.starts_with("```") { fence = !fence; }
            doc.blocks.push(Block::Text { text: line.to_string() });
        }
        i += 1;
    }
    close(&mut stack, &mut doc, 0);
    doc
}

// ───────────────────────── render ─────────────────────────

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn render_task(t: &Task, level: usize, out: &mut String) {
    let pad = "  ".repeat(level);
    out.push_str(&format!("{pad}- [{}] {}", if t.done { 'x' } else { ' ' }, one_line(&t.title)));
    match t.prio.as_str() {
        "high" => out.push_str(" ⏫"),
        "medium" => out.push_str(" 🔼"),
        "low" => out.push_str(" 🔽"),
        _ => {}
    }
    for (mark, v, ok) in [
        ("🔁", &t.repeat, repeat_rule(&t.repeat).is_some()),
        ("⏰", &t.remind, is_datetime(&t.remind)),
        ("📅", &t.due, is_date(&t.due)),
        ("✅", &t.done_on, t.done && is_date(&t.done_on)),
    ] {
        if ok { out.push_str(&format!(" {mark} {v}")); }
    }
    out.push('\n');
    for l in t.note.trim_end().lines() {
        if l.trim().is_empty() {
            out.push('\n');
        } else {
            let esc = if checkbox(l.trim_start()).is_some() { "\\" } else { "" };
            let (w, s) = indent(l);
            out.push_str(&format!("{pad}  {}{esc}{s}\n", " ".repeat(w)));
        }
    }
    for s in &t.subs {
        render_task(s, level + 1, out);
    }
}

pub fn render(d: &Doc) -> String {
    let mut out = String::new();
    if !d.title.trim().is_empty() {
        out.push_str(&format!("# {}\n\n", one_line(&d.title)));
    }
    for b in &d.blocks {
        match b {
            Block::Task(t) => render_task(t, 0, &mut out),
            Block::Text { text } => {
                out.push_str(text.trim_end());
                out.push('\n');
            }
        }
    }
    out
}

// ───────────────────────── merge ─────────────────────────

fn bigrams(s: &str) -> Vec<(char, char)> {
    let c: Vec<char> = s.to_lowercase().chars().collect();
    c.windows(2).map(|w| (w[0], w[1])).collect()
}

/// 0..1: how likely `b` is a corrected `a`.
fn similar(a: &str, b: &str) -> f64 {
    let (la, lb) = (a.to_lowercase(), b.to_lowercase());
    if la.chars().count().min(lb.chars().count()) >= 3 && (la.starts_with(&lb) || lb.starts_with(&la)) {
        return 0.9;
    }
    let (x, mut y) = (bigrams(a), bigrams(b));
    let total = x.len() + y.len();
    if total == 0 {
        return 0.0;
    }
    let mut hit = 0;
    for g in x {
        if let Some(i) = y.iter().position(|h| *h == g) {
            y.swap_remove(i);
            hit += 1;
        }
    }
    2.0 * hit as f64 / total as f64
}

/// Identity of every block: its text, numbered when it occurs more than once.
fn keys(blocks: &[Block]) -> Vec<String> {
    let mut seen: HashMap<String, usize> = HashMap::new();
    blocks
        .iter()
        .map(|b| {
            let k = match b {
                Block::Task(t) => format!("t:{}", one_line(&t.title).to_lowercase()),
                Block::Text { text } => format!("x:{}", text.trim_end()),
            };
            let n = seen.entry(k.clone()).or_insert(0);
            *n += 1;
            format!("{k}#{n}")
        })
        .collect()
}

/// The keys of `side`, where a reworded task gets the key it had in `base`.
fn side_keys(base: &[Block], bk: &[String], side: &[Block]) -> Vec<String> {
    let mut sk = keys(side);
    let have: HashSet<String> = sk.iter().cloned().collect();
    let mut gone: Vec<usize> = (0..base.len()).filter(|i| !have.contains(&bk[*i])).collect();
    for (i, b) in side.iter().enumerate() {
        let Block::Task(t) = b else { continue };
        if bk.contains(&sk[i]) {
            continue;
        }
        let best = gone
            .iter()
            .enumerate()
            .filter_map(|(g, bi)| match &base[*bi] {
                Block::Task(o) => Some((g, similar(&o.title, &t.title))),
                _ => None,
            })
            .filter(|(_, s)| *s >= 0.6)
            .max_by(|a, b| a.1.total_cmp(&b.1));
        if let Some((g, _)) = best {
            sk[i] = bk[gone.remove(g)].clone();
        }
    }
    sk
}

fn pick(base: Option<&str>, a: &str, b: &str) -> String {
    match base {
        Some(o) if a == o => b.into(),
        Some(_) => a.into(),
        None if a.is_empty() => b.into(),
        None => a.into(),
    }
}

/// Text changed on both sides: nothing is dropped.
fn pick_text(base: Option<&str>, a: &str, b: &str, sep: &str) -> String {
    let o = base.unwrap_or("");
    if a == b || b == o || a.contains(b) {
        a.into()
    } else if a == o || b.contains(a) {
        b.into()
    } else {
        format!("{a}{sep}{b}")
    }
}

fn merge_task(o: Option<&Task>, a: &Task, b: &Task) -> Task {
    let f = |g: fn(&Task) -> &String| pick(o.map(|t| g(t).as_str()), g(a), g(b));
    let done = match o {
        Some(o) if a.done == o.done => b.done,
        Some(_) => a.done,
        None => a.done || b.done,
    };
    let subs = |t: &Task| t.subs.iter().cloned().map(Block::Task).collect::<Vec<_>>();
    let merged = merge_blocks(&o.map(subs).unwrap_or_default(), &subs(a), &subs(b));
    Task {
        title: pick_text(o.map(|t| t.title.as_str()), &a.title, &b.title, " / "),
        done,
        due: f(|t| &t.due),
        remind: f(|t| &t.remind),
        prio: f(|t| &t.prio),
        repeat: f(|t| &t.repeat),
        done_on: if done { f(|t| &t.done_on) } else { String::new() },
        note: pick_text(o.map(|t| t.note.as_str()), &a.note, &b.note, "\n"),
        subs: merged.into_iter().filter_map(|b| if let Block::Task(t) = b { Some(t) } else { None }).collect(),
    }
}

fn merge_blocks(base: &[Block], a: &[Block], b: &[Block]) -> Vec<Block> {
    let bk = keys(base);
    let (ak, ck) = (side_keys(base, &bk, a), side_keys(base, &bk, b));
    let find = |ks: &[String], bl: &[Block], k: &String| ks.iter().position(|x| x == k).map(|i| bl[i].clone());
    let one = |k: &String| -> Option<Block> {
        let (o, x, y) = (find(&bk, base, k), find(&ak, a, k), find(&ck, b, k));
        match (o, x, y) {
            (o, Some(Block::Task(x)), Some(Block::Task(y))) => {
                let o = if let Some(Block::Task(o)) = &o { Some(o) } else { None };
                Some(Block::Task(merge_task(o, &x, &y)))
            }
            (_, Some(x), Some(_)) => Some(x),
            // deleted on one side: gone, unless the other side changed it meanwhile
            (Some(o), Some(x), None) | (Some(o), None, Some(x)) => (x != o).then_some(x),
            (None, Some(x), None) | (None, None, Some(x)) => Some(x),
            (_, None, None) => None,
        }
    };
    // the side that reordered the list gives the order
    let common = |ks: &[String], of: &[String]| ks.iter().filter(|k| of.contains(k)).cloned().collect::<Vec<_>>();
    let a_moved = common(&ak, &bk) != common(&bk, &ak);
    let (first, second) = if a_moved { (&ak, &ck) } else { (&ck, &ak) };
    let mut order = first.clone();
    for (i, k) in second.iter().enumerate() {
        if order.contains(k) {
            continue;
        }
        let at = second[..i].iter().rev().find_map(|p| order.iter().position(|x| x == p)).map_or(0, |p| p + 1);
        order.insert(at, k.clone());
    }
    order.iter().filter_map(one).collect()
}

/// Merges two versions that both grew out of `base`, task by task.
pub fn merge(base: &Doc, a: &Doc, b: &Doc) -> Doc {
    Doc { title: pick(Some(&base.title), &a.title, &b.title), blocks: merge_blocks(&base.blocks, &a.blocks, &b.blocks) }
}

/// `merge` on the text of the files.
pub fn merge_text(base: &str, a: &str, b: &str) -> String {
    if a == b || b == base {
        return a.to_string();
    }
    if a == base {
        return b.to_string();
    }
    render(&merge(&parse(base), &parse(a), &parse(b)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST: &str = "# Bevásárlás\n\n## Tejtermék\n- [ ] Tej ⏫ 🔁 every 2 weeks ⏰ 2027-01-02 17:30 📅 2027-01-02\n  a kék dobozos\n\n  második bekezdés\n  - [ ] laktózmentes\n- [x] Vaj ✅ 2026-12-30\n\nszabad szöveg\n";

    fn task<'a>(d: &'a Doc, title: &str) -> &'a Task {
        d.blocks.iter().find_map(|b| match b { Block::Task(t) if t.title == title => Some(t), _ => None }).unwrap_or_else(|| panic!("no {title}"))
    }

    #[test]
    fn round_trip() {
        let d = parse(LIST);
        assert_eq!(d.title, "Bevásárlás");
        let t = task(&d, "Tej");
        assert_eq!((t.prio.as_str(), t.due.as_str(), t.remind.as_str(), t.repeat.as_str()), ("high", "2027-01-02", "2027-01-02 17:30", "every 2 weeks"));
        assert_eq!(t.note, "a kék dobozos\n\nmásodik bekezdés");
        assert_eq!(t.subs[0].title, "laktózmentes");
        assert_eq!(task(&d, "Vaj").done_on, "2026-12-30");
        assert_eq!(render(&d), LIST);
        assert_eq!(parse(&render(&d)), d);
    }

    #[test]
    fn foreign_text_survives() {
        // marks that are not understood stay in the title; code blocks are not tasks
        let s = "- [ ] Vegyél ⏰ ébresztőt 🔁 every Monday 📅 hamarosan #otthon ⏳ 2027-01-01\n```\n- [ ] kód\n```\n1. egy\n* pont\n";
        assert_eq!(render(&parse(s)), s);
        assert_eq!(render(&parse("* [X] a\r\n\t+ [ ] b\r\n")), "- [x] a\n  - [ ] b\n");
        assert_eq!(render(&parse("")), "");
    }

    #[test]
    fn note_that_looks_like_a_task() {
        let d = Doc { title: String::new(), blocks: vec![Block::Task(Task { title: "a\nb".into(), note: "- [ ] nem feladat\n    kód".into(), ..Default::default() })] };
        let back = parse(&render(&d));
        let t = task(&back, "a b");
        assert!(t.subs.is_empty());
        assert_eq!(t.note, "- [ ] nem feladat\n    kód");
    }

    #[test]
    fn json_shape() {
        let v = serde_json::to_value(parse("## H\n- [ ] a\n")).unwrap();
        assert_eq!(v["blocks"][0]["kind"], "text");
        assert_eq!(v["blocks"][1]["kind"], "task");
        let d: Doc = serde_json::from_str(r#"{"blocks":[{"kind":"task","title":"x"}]}"#).unwrap();
        assert_eq!(render(&d), "- [ ] x\n");
    }

    #[test]
    fn merges_both_sides() {
        let base = "- [ ] Tej\n- [ ] Kenyér\n- [ ] Alma\n";
        let a = "- [x] Tej ✅ 2026-12-30\n- [ ] Kenyér\n- [ ] Alma\n- [ ] Sajt\n"; // ticked, added
        let b = "- [ ] Tej\n  2 liter\n- [ ] Alma\n- [ ] Tojás\n"; // note, deleted, added
        let m = merge_text(base, a, b);
        assert_eq!(m, "- [x] Tej ✅ 2026-12-30\n  2 liter\n- [ ] Alma\n- [ ] Sajt\n- [ ] Tojás\n");
    }

    #[test]
    fn edit_beats_delete_and_rename_is_followed() {
        let base = "- [ ] Tej\n- [ ] Kenyér\n";
        assert_eq!(merge_text(base, "- [ ] Tej\n", "- [ ] Tej\n- [x] Kenyér\n"), "- [ ] Tej\n- [x] Kenyér\n");
        // reworded here, ticked there: one task, not two
        assert_eq!(merge_text(base, "- [ ] Tej 2,8%\n- [ ] Kenyér\n", "- [x] Tej\n- [ ] Kenyér\n"), "- [x] Tej 2,8%\n- [ ] Kenyér\n");
        // another word in its place is another task
        assert_eq!(merge_text("- [ ] Tej\n", "- [ ] Szalámi\n", "- [x] Tej\n"), "- [ ] Szalámi\n- [x] Tej\n");
        // reworded differently on both sides: both texts are kept
        assert_eq!(merge_text("- [ ] Kenyér\n", "- [ ] Kenyér barna\n", "- [ ] Kenyér fehér\n"), "- [ ] Kenyér barna / Kenyér fehér\n");
    }

    #[test]
    fn merge_without_base_is_a_union() {
        assert_eq!(merge_text("", "- [ ] a1\n- [ ] közös\n", "- [x] közös\n- [ ] b1\n"), "- [ ] a1\n- [x] közös\n- [ ] b1\n");
    }

    #[test]
    fn merges_order_and_subtasks() {
        let base = "- [ ] a1\n  - [ ] s1\n- [ ] b1\n- [ ] c1\n";
        let a = "- [ ] c1\n- [ ] a1\n  - [ ] s1\n- [ ] b1\n";
        let b = "- [ ] a1\n  - [x] s1\n  - [ ] s2\n- [ ] b1\n- [ ] c1\n";
        assert_eq!(merge_text(base, a, b), "- [ ] c1\n- [ ] a1\n  - [x] s1\n  - [ ] s2\n- [ ] b1\n");
        assert_eq!(merge_text(base, b, a), merge_text(base, a, b));
    }
}
