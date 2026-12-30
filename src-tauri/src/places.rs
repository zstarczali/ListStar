//! Places (a shop, home, the office) and which lists belong to them, kept in a
//! small hidden file in the lists folder so the sync carries them along, like
//! the stars (`stars.rs`): every entry has the time it was set, two versions
//! merge entry by entry and the later one wins. A deleted place stays in the
//! file as `on: false`: without it the other devices would bring it back.

use crate::lists;
use crate::settings::tr;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

pub const FILE: &str = ".liststar-places.json";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Place {
    pub name: String,
    pub lat: f64,
    pub lon: f64,
    /// Metres
    pub radius: u32,
    pub on: bool,
    /// When it was set (ms)
    pub t: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default)]
pub struct Link {
    /// Ids of the places of a list
    pub places: Vec<String>,
    pub t: i64,
}

#[derive(Serialize, Deserialize, Default, Debug, PartialEq, Clone)]
#[serde(default)]
pub struct Places {
    pub v: u32,
    /// id → place
    pub places: BTreeMap<String, Place>,
    /// list path → its places
    pub links: BTreeMap<String, Link>,
}

/// The app and the sync both write the file: one at a time.
static LOCK: Mutex<()> = Mutex::new(());

pub fn is_file(rel: &str) -> bool {
    rel.eq_ignore_ascii_case(FILE)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn parse(data: &[u8]) -> Places {
    serde_json::from_slice(data).unwrap_or_default()
}

fn to_bytes(p: &Places) -> Vec<u8> {
    let mut out = serde_json::to_vec_pretty(&Places { v: 1, ..p.clone() }).unwrap_or_default();
    out.push(b'\n');
    out
}

fn load(root: &Path) -> Places {
    std::fs::read(root.join(FILE)).map(|d| parse(&d)).unwrap_or_default()
}

fn save(root: &Path, p: &Places) -> Result<(), String> {
    lists::write_atomic(&root.join(FILE), &to_bytes(p))
}

pub fn merge(a: &Places, b: &Places) -> Places {
    let mut out = Places { v: 1, ..a.clone() };
    for (k, p) in &b.places {
        // on a tie the one that still exists, so both sides agree
        if out.places.get(k).map_or(true, |o| (p.t, p.on) > (o.t, o.on)) {
            out.places.insert(k.clone(), p.clone());
        }
    }
    for (k, l) in &b.links {
        if out.links.get(k).map_or(true, |o| (l.t, &l.places) > (o.t, &o.places)) {
            out.links.insert(k.clone(), l.clone());
        }
    }
    out
}

/// What the UI sees: the existing places and the lists with a place.
fn visible(mut p: Places) -> Places {
    p.places.retain(|_, x| x.on);
    for l in p.links.values_mut() {
        l.places.retain(|id| p.places.contains_key(id));
    }
    p.links.retain(|_, l| !l.places.is_empty());
    p
}

pub fn list(root: &Path) -> Places {
    let _g = LOCK.lock().unwrap();
    visible(load(root))
}

/// Adds or changes place `id` (`None` = delete it).
pub fn set_place(root: &Path, id: &str, place: Option<Place>) -> Result<Places, String> {
    let _g = LOCK.lock().unwrap();
    let mut p = load(root);
    let old = p.places.get(id).cloned();
    let t = old.as_ref().map_or(now_ms(), |o| now_ms().max(o.t + 1));
    let new = match place {
        Some(n) => {
            if !(n.lat.abs() <= 90.0 && n.lon.abs() <= 180.0) || n.name.trim().is_empty() || id.is_empty() {
                return Err(tr("Érvénytelen hely: név és koordináták kellenek.", "Invalid place: a name and coordinates are needed."));
            }
            Place { name: n.name.trim().into(), radius: n.radius.clamp(50, 5000), on: true, t, ..n }
        }
        None => match old {
            Some(o) => Place { on: false, t, ..o },
            None => return Ok(visible(p)),
        },
    };
    p.places.insert(id.into(), new);
    save(root, &p)?;
    Ok(visible(p))
}

/// Sets the places of lists: `(path, place ids)`.
pub fn link(root: &Path, changes: &[(String, Vec<String>)]) -> Result<Places, String> {
    let _g = LOCK.lock().unwrap();
    let mut p = load(root);
    let mut ch = false;
    for (rel, ids) in changes {
        let old = p.links.get(rel);
        if old.map_or(ids.is_empty(), |o| o.places == *ids) {
            continue;
        }
        let t = old.map_or(now_ms(), |o| now_ms().max(o.t + 1));
        p.links.insert(rel.clone(), Link { places: ids.clone(), t });
        ch = true;
    }
    if ch {
        save(root, &p)?;
    }
    Ok(visible(p))
}

/// Changed on both sides: merges `theirs` into the local file, returns the result (to upload).
pub fn merge_local(root: &Path, theirs: &[u8]) -> Result<Vec<u8>, String> {
    let _g = LOCK.lock().unwrap();
    let merged = merge(&load(root), &parse(theirs));
    save(root, &merged)?;
    Ok(to_bytes(&merged))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn places_merge_and_delete() {
        let d = std::env::temp_dir().join(format!("liststar-places-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let shop = Place { name: " Bolt ".into(), lat: 47.5, lon: 19.04, radius: 10, ..Default::default() };
        let p = set_place(&d, "p1", Some(shop.clone())).unwrap();
        assert_eq!((p.places["p1"].name.as_str(), p.places["p1"].radius), ("Bolt", 50));
        assert!(set_place(&d, "p2", Some(Place { lat: 95.0, ..shop.clone() })).is_err());
        let p = link(&d, &[("Bevásárlás.md".into(), vec!["p1".into()])]).unwrap();
        assert_eq!(p.links["Bevásárlás.md"].places, vec!["p1"]);
        let before = load(&d);
        // a deleted place takes its links along, and an older copy does not bring it back
        assert!(set_place(&d, "p1", None).unwrap().links.is_empty());
        merge_local(&d, &to_bytes(&before)).unwrap();
        assert!(list(&d).places.is_empty());
        let (x, y) = (load(&d), before);
        assert_eq!(merge(&x, &y), merge(&y, &x));
        let _ = std::fs::remove_dir_all(&d);
    }
}
