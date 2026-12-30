//! Two-way sync of the lists folder with one target.
//!
//! Three-way comparison per file: the local file, the remote file and the
//! state saved after the previous sync (content hash and remote rev). Whatever
//! changed on one side only is copied to the other; deletions are copied too.
//! When both sides changed a list, the two versions are merged task by task
//! (`tasks.rs`) with the text of the previous sync as their common ancestor.
//! Only what cannot be merged (not UTF-8 text) gets a conflict copy.
//!
//! Safety nets: the state belongs to one lists folder + target address (change
//! either and the next sync is a fresh, merge-only first sync); a sync that
//! would delete many files stops and asks; local deletions go to the recycle bin.

use crate::lists;
use crate::remote::{Remote, RemoteFile};
use crate::settings::{tr, Target};
use crate::{colors, places, stars, tasks};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// What was true of a file after the last successful sync.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct Base {
    pub rel: String,
    /// sha256 of the content
    pub hash: String,
    /// Remote rev
    pub rev: String,
    /// Local mtime (ms) and size: unchanged ones are not hashed again
    pub mtime: i64,
    pub size: u64,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
pub struct State {
    /// Lists folder + target address this state belongs to
    pub key: String,
    /// lower-case relative path → base
    pub files: HashMap<String, Base>,
    pub last_sync: i64,
    pub last_ok: bool,
    pub last_msg: String,
}

#[derive(Serialize, Default, Debug)]
pub struct Report {
    pub uploaded: u32,
    pub downloaded: u32,
    pub deleted_local: u32,
    pub deleted_remote: u32,
    /// Lists changed on both sides and merged
    pub merged: Vec<String>,
    /// Conflict copies created (relative paths)
    pub conflicts: Vec<String>,
    pub errors: Vec<String>,
    /// Local lists written or deleted by the sync (the UI reloads them)
    pub changed: Vec<String>,
    /// Notes in sync after the run
    pub files: usize,
    pub ms: u64,
}

#[derive(Serialize)]
pub struct Info {
    pub id: String,
    pub last_sync: i64,
    pub ok: bool,
    pub msg: String,
    pub files: usize,
}

static RUNNING: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn hash(data: &[u8]) -> String {
    let d = Sha256::digest(data);
    d.iter().map(|b| format!("{b:02x}")).collect()
}

fn key_of(rel: &str) -> String {
    rel.to_lowercase()
}

fn state_path(dir: &Path, id: &str) -> PathBuf {
    let safe: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    dir.join("sync").join(format!("{}.json", if safe.is_empty() { "target" } else { &safe }))
}

pub fn load_state(dir: &Path, id: &str) -> State {
    std::fs::read_to_string(state_path(dir, id)).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save_state(dir: &Path, id: &str, st: &State) -> Result<(), String> {
    let p = state_path(dir, id);
    let json = serde_json::to_string(st).map_err(|e| e.to_string())?;
    lists::write_atomic(&p, json.as_bytes())
}

pub fn forget(dir: &Path, id: &str) {
    let p = state_path(dir, id);
    let _ = std::fs::remove_dir_all(p.with_extension("base"));
    let _ = std::fs::remove_file(p);
}

// ── the text of the lists at the previous sync: the common ancestor of a merge ──

fn base_dir(dir: &Path, id: &str) -> PathBuf {
    state_path(dir, id).with_extension("base")
}

/// Keeps the content just synced (named by its hash). Without it the next merge
/// still works, only a deletion made on one side may come back.
fn remember(dir: &Path, id: &str, hash: &str, data: &[u8]) {
    let p = base_dir(dir, id).join(hash);
    if !p.exists() {
        let _ = lists::write_atomic(&p, data);
    }
}

fn recall(dir: &Path, id: &str, hash: Option<&str>) -> String {
    hash.and_then(|h| std::fs::read_to_string(base_dir(dir, id).join(h)).ok()).unwrap_or_default()
}

/// Drops the texts no list refers to any more.
fn sweep(dir: &Path, id: &str, st: &State) {
    let used: HashSet<&str> = st.files.values().map(|b| b.hash.as_str()).collect();
    for e in std::fs::read_dir(base_dir(dir, id)).into_iter().flatten().flatten() {
        if !used.contains(e.file_name().to_string_lossy().as_ref()) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

pub fn info(dir: &Path, targets: &[Target]) -> Vec<Info> {
    targets
        .iter()
        .map(|t| {
            let st = load_state(dir, &t.id);
            Info { id: t.id.clone(), last_sync: st.last_sync, ok: st.last_ok, msg: st.last_msg, files: st.files.len() }
        })
        .collect()
}

/// Identity of "these lists with this remote place": a different one starts afresh.
fn identity(lists_dir: &Path, t: &Target) -> String {
    let place = match t.kind.as_str() {
        "folder" => t.path.trim().replace('\\', "/").trim_end_matches('/').to_lowercase(),
        "webdav" => format!("{}|{}|{}", t.url.trim().trim_end_matches('/'), t.user, t.path.trim().trim_matches('/')),
        _ => format!("{}|{}", t.client_id.trim(), t.path.trim().trim_matches('/').to_lowercase()),
    };
    format!("{}|{}|{}", lists_dir.to_string_lossy().replace('\\', "/").to_lowercase(), t.kind, place)
}

struct Local {
    rel: String,
    hash: String,
    mtime: i64,
    size: u64,
}

fn scan_local(root: &Path, exts: &[String], base: &HashMap<String, Base>) -> Result<HashMap<String, Local>, String> {
    let mut out = HashMap::new();
    let mut files = lists::list(root, exts)?;
    // the stars and the colours travel with the lists
    for f in lists::META_FILES {
        if let Ok(m) = std::fs::metadata(root.join(f)) {
            files.push(lists::Entry { rel: (*f).into(), dir: false, size: m.len(), mtime: lists::mtime_ms(&m) });
        }
    }
    for e in files {
        if e.dir {
            continue;
        }
        let k = key_of(&e.rel);
        let known = base.get(&k).filter(|b| b.mtime == e.mtime && b.size == e.size && !b.hash.is_empty());
        let h = match known {
            Some(b) => b.hash.clone(),
            None => match std::fs::read(root.join(&e.rel)) {
                Ok(buf) => hash(&buf),
                Err(_) => continue, // locked / vanished: next time
            },
        };
        out.insert(k, Local { rel: e.rel, hash: h, mtime: e.mtime, size: e.size });
    }
    Ok(out)
}

/// The local file still is what the scan saw (the editor may save meanwhile).
fn unchanged_since_scan(root: &Path, l: Option<&Local>, rel: &str) -> bool {
    let p = root.join(rel);
    match (l, std::fs::metadata(&p)) {
        (Some(l), Ok(m)) => lists::mtime_ms(&m) == l.mtime && m.len() == l.size,
        (None, Err(_)) => true,
        _ => false,
    }
}

/// `dir/name (conflict 2026-11-15 1430).md`, unique in the lists folder.
fn conflict_name(root: &Path, rel: &str) -> String {
    let (dir, file) = match rel.rsplit_once('/') {
        Some((d, f)) => (d, f),
        None => ("", rel),
    };
    let (stem, ext) = match file.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (file.to_string(), String::new()),
    };
    let label = format!("{} {}", tr("ütközés", "conflict"), chrono::Local::now().format("%Y-%m-%d %H%M"));
    lists::unique(root, dir, &format!("{stem} ({label})"), &ext).unwrap_or_else(|_| format!("{rel}.conflict"))
}

fn merge_meta(root: &Path, rel: &str, theirs: &[u8]) -> Result<Vec<u8>, String> {
    if stars::is_file(rel) {
        stars::merge_local(root, theirs)
    } else if colors::is_file(rel) {
        colors::merge_local(root, theirs)
    } else {
        places::merge_local(root, theirs)
    }
}

enum Act {
    Upload(String),
    Download(String),
    DelRemote(String),
    DelLocal(String),
    /// Changed on both sides (or new on both): compare, maybe conflict copy
    Both(String),
    /// Gone on both sides: drop from the state
    Forget(String),
}

pub struct Run<'a> {
    pub lists_dir: &'a Path,
    pub exts: &'a [String],
    pub state_dir: &'a Path,
    pub target: &'a Target,
    /// Run even when many files would be deleted
    pub force: bool,
    pub progress: &'a (dyn Fn(usize, usize, &str) + Sync),
    pub on_token: &'a (dyn Fn(&str) + Sync),
}

pub async fn run(r: Run<'_>) -> Result<Report, String> {
    let id = r.target.id.clone();
    {
        let mut running = RUNNING.lock().unwrap();
        if running.contains(&id) {
            return Err("SYNC_BUSY".into());
        }
        running.push(id.clone());
    }
    let started = std::time::Instant::now();
    let res = run_inner(&r).await;
    RUNNING.lock().unwrap().retain(|x| x != &id);

    // remember the outcome for the status bar
    let mut st = load_state(r.state_dir, &id);
    st.last_sync = now_ms();
    match &res {
        Ok(rep) => {
            st.last_ok = rep.errors.is_empty();
            st.last_msg = rep.errors.first().cloned().unwrap_or_default();
        }
        Err(e) if e.starts_with("SYNC_MASS_DELETE") || e == "SYNC_BUSY" => {}
        Err(e) => {
            st.last_ok = false;
            st.last_msg = e.clone();
        }
    }
    let _ = save_state(r.state_dir, &id, &st);
    res.map(|mut rep| {
        rep.ms = started.elapsed().as_millis() as u64;
        rep
    })
}

async fn run_inner(r: &Run<'_>) -> Result<Report, String> {
    let root = r.lists_dir;
    if r.target.kind == "folder" {
        // a target inside the lists folder (or the other way round) would copy itself forever
        let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let (n, t) = (canon(root), canon(Path::new(r.target.path.trim())));
        if t.starts_with(&n) || n.starts_with(&t) {
            return Err(tr(
                "A cél mappa nem lehet a listák mappája, és nem lehet benne vagy fölötte.",
                "The target folder cannot be the lists folder, nor inside or above it.",
            ));
        }
    }
    let ident = identity(root, r.target);
    let mut st = load_state(r.state_dir, &r.target.id);
    if st.key != ident {
        // other lists folder or other remote place: the old state means nothing here
        st.files.clear();
        st.key = ident;
    }
    let remote = Remote::open(r.target, r.on_token).await?;

    let local = {
        let (root, exts, base) = (root.to_path_buf(), r.exts.to_vec(), st.files.clone());
        tauri::async_runtime::spawn_blocking(move || scan_local(&root, &exts, &base)).await.map_err(|e| e.to_string())??
    };
    let remote_files: HashMap<String, RemoteFile> = remote
        .list()
        .await?
        .into_iter()
        .filter(|f| lists::is_meta(&f.rel) || lists::is_list(f.rel.rsplit('/').next().unwrap_or(&f.rel), r.exts))
        .map(|f| (key_of(&f.rel), f))
        .collect();

    // ── plan ──
    let keys: BTreeSet<String> = local.keys().chain(remote_files.keys()).chain(st.files.keys()).cloned().collect();
    let mut plan = vec![];
    for k in keys {
        let (l, rm, b) = (local.get(&k), remote_files.get(&k), st.files.get(&k));
        let lc = match (l, b) {
            (Some(l), Some(b)) => l.hash != b.hash,
            (None, None) => false,
            _ => true,
        };
        let rc = match (rm, b) {
            (Some(rm), Some(b)) => rm.rev != b.rev,
            (None, None) => false,
            _ => true,
        };
        let act = match (lc, rc, l.is_some(), rm.is_some()) {
            (false, false, true, true) => continue,
            (false, false, _, _) => Act::Forget(k),
            (true, false, true, _) => Act::Upload(k),
            (true, false, false, true) => Act::DelRemote(k),
            (true, false, false, false) => Act::Forget(k),
            (false, true, _, true) => Act::Download(k),
            (false, true, true, false) => Act::DelLocal(k),
            (false, true, false, false) => Act::Forget(k),
            // both changed
            (true, true, true, true) => Act::Both(k),
            (true, true, true, false) => Act::Upload(k),   // edited here, deleted there: keep the edit
            (true, true, false, true) => Act::Download(k), // deleted here, edited there: keep the edit
            (true, true, false, false) => Act::Forget(k),
        };
        plan.push(act);
    }

    let deletions = plan.iter().filter(|a| matches!(a, Act::DelLocal(_) | Act::DelRemote(_))).count();
    if !r.force && deletions > 10 && deletions * 2 > st.files.len() {
        return Err(format!("SYNC_MASS_DELETE:{deletions}"));
    }

    // ── execute ──
    let mut rep = Report::default();
    let total = plan.iter().filter(|a| !matches!(a, Act::Forget(_))).count();
    let mut done = 0;
    let mut changed: HashSet<String> = HashSet::new();
    for act in plan {
        let res: Result<(), String> = async {
            match &act {
                Act::Forget(k) => {
                    st.files.remove(k);
                }
                Act::Upload(k) => {
                    let l = &local[k];
                    (r.progress)(done, total, &l.rel);
                    let p = root.join(&l.rel);
                    let m = std::fs::metadata(&p).map_err(|e| format!("{}: {e}", l.rel))?;
                    let data = std::fs::read(&p).map_err(|e| format!("{}: {e}", l.rel))?;
                    let h = hash(&data);
                    remember(r.state_dir, &r.target.id, &h, &data);
                    let rev = remote.put(&l.rel, data).await?;
                    st.files.insert(k.clone(), Base { rel: l.rel.clone(), hash: h, rev, mtime: lists::mtime_ms(&m), size: m.len() });
                    rep.uploaded += 1;
                }
                Act::Download(k) => {
                    let rm = &remote_files[k];
                    // a local file of the same name in another letter case keeps its name
                    let rel = local.get(k).map(|l| l.rel.clone()).unwrap_or_else(|| rm.rel.clone());
                    (r.progress)(done, total, &rel);
                    if !unchanged_since_scan(root, local.get(k), &rel) {
                        return Ok(()); // edited meanwhile: next sync sorts it out
                    }
                    let data = remote.get(&rm.rel).await?;
                    let p = lists::safe_join(root, &rel)?;
                    if lists::is_meta(&rel) {
                        // the app may have written since the scan: merged, not replaced
                        merge_meta(root, &rel, &data)?;
                    } else {
                        let _g = lists::WRITE.lock().unwrap();
                        // ticked off during the download: next sync merges it
                        if !unchanged_since_scan(root, local.get(k), &rel) {
                            return Ok(());
                        }
                        lists::write_atomic(&p, &data)?;
                        remember(r.state_dir, &r.target.id, &hash(&data), &data);
                    }
                    let m = std::fs::metadata(&p).map_err(|e| e.to_string())?;
                    st.files.insert(k.clone(), Base { rel: rel.clone(), hash: hash(&data), rev: rm.rev.clone(), mtime: lists::mtime_ms(&m), size: m.len() });
                    changed.insert(rel);
                    rep.downloaded += 1;
                }
                Act::DelRemote(k) => {
                    let rel = st.files.get(k).map(|b| b.rel.clone()).unwrap_or_else(|| remote_files[k].rel.clone());
                    (r.progress)(done, total, &rel);
                    remote.delete(&remote_files[k].rel).await?;
                    st.files.remove(k);
                    rep.deleted_remote += 1;
                }
                Act::DelLocal(k) => {
                    let l = &local[k];
                    (r.progress)(done, total, &l.rel);
                    if !unchanged_since_scan(root, Some(l), &l.rel) {
                        return Ok(());
                    }
                    lists::delete(root, &l.rel)?;
                    st.files.remove(k);
                    changed.insert(l.rel.clone());
                    rep.deleted_local += 1;
                }
                Act::Both(k) => {
                    let (l, rm) = (&local[k], &remote_files[k]);
                    (r.progress)(done, total, &l.rel);
                    let theirs = remote.get(&rm.rel).await?;
                    if lists::is_meta(&l.rel) {
                        // stars, colours or places set on several devices: merge, never a conflict copy
                        let merged = merge_meta(root, &l.rel, &theirs)?;
                        let m = std::fs::metadata(root.join(&l.rel)).map_err(|e| e.to_string())?;
                        let rev = if merged == theirs { rm.rev.clone() } else { remote.put(&l.rel, merged.clone()).await? };
                        st.files.insert(k.clone(), Base { rel: l.rel.clone(), hash: hash(&merged), rev, mtime: lists::mtime_ms(&m), size: m.len() });
                        changed.insert(l.rel.clone());
                        return Ok(());
                    }
                    let p = root.join(&l.rel);
                    let m = std::fs::metadata(&p).map_err(|e| format!("{}: {e}", l.rel))?;
                    let ours = std::fs::read(&p).map_err(|e| format!("{}: {e}", l.rel))?;
                    let h = hash(&ours);
                    if hash(&theirs) == h {
                        // the same content on both sides (e.g. first sync of a copy)
                        remember(r.state_dir, &r.target.id, &h, &ours);
                        st.files.insert(k.clone(), Base { rel: l.rel.clone(), hash: h, rev: rm.rev.clone(), mtime: lists::mtime_ms(&m), size: m.len() });
                        return Ok(());
                    }
                    if let Ok(their_text) = String::from_utf8(theirs.clone()) {
                        let base = recall(r.state_dir, &r.target.id, st.files.get(k).map(|b| b.hash.as_str()));
                        // under the lock: the app may be saving the same list
                        let written = {
                            let _g = lists::WRITE.lock().unwrap();
                            match std::fs::read_to_string(&p) {
                                Ok(our_text) => {
                                    let text = tasks::merge_text(&base, &our_text, &their_text);
                                    if text != our_text {
                                        lists::write_atomic(&p, text.as_bytes())?;
                                    }
                                    Some((text, std::fs::metadata(&p).map_err(|e| e.to_string())?))
                                }
                                Err(_) => None, // not UTF-8
                            }
                        };
                        if let Some((text, m)) = written {
                            let data = text.into_bytes();
                            let h = hash(&data);
                            let rev = if data == theirs { rm.rev.clone() } else { remote.put(&l.rel, data.clone()).await? };
                            remember(r.state_dir, &r.target.id, &h, &data);
                            st.files.insert(k.clone(), Base { rel: l.rel.clone(), hash: h, rev, mtime: lists::mtime_ms(&m), size: m.len() });
                            changed.insert(l.rel.clone());
                            rep.merged.push(l.rel.clone());
                            return Ok(());
                        }
                    }
                    // keep both: theirs as a conflict copy here and there, ours under the name
                    let copy = conflict_name(root, &l.rel);
                    let cp = lists::safe_join(root, &copy)?;
                    lists::write_atomic(&cp, &theirs)?;
                    let cm = std::fs::metadata(&cp).map_err(|e| e.to_string())?;
                    let crev = remote.put(&copy, theirs.clone()).await?;
                    st.files.insert(key_of(&copy), Base { rel: copy.clone(), hash: hash(&theirs), rev: crev, mtime: lists::mtime_ms(&cm), size: cm.len() });
                    let rev = remote.put(&l.rel, ours).await?;
                    st.files.insert(k.clone(), Base { rel: l.rel.clone(), hash: h, rev, mtime: lists::mtime_ms(&m), size: m.len() });
                    changed.insert(copy.clone());
                    rep.conflicts.push(copy);
                    rep.uploaded += 1;
                }
            }
            Ok(())
        }
        .await;
        if !matches!(act, Act::Forget(_)) {
            done += 1;
        }
        if let Err(e) = res {
            rep.errors.push(e);
            if rep.errors.len() >= 20 {
                rep.errors.push(tr("Túl sok hiba, a szinkron leállt.", "Too many errors, the sync stopped."));
                break;
            }
        }
    }
    (r.progress)(total, total, "");
    rep.files = st.files.len();
    rep.changed = changed.into_iter().collect();
    save_state(r.state_dir, &r.target.id, &st)?;
    sweep(r.state_dir, &r.target.id, &st);
    Ok(rep)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("liststar-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn target(dir: &Path) -> Target {
        // an id of its own per test: run() refuses a second sync of the same id (SYNC_BUSY), and the tests run in parallel
        let id = format!("t-{}", dir.file_name().unwrap().to_string_lossy());
        Target { id, name: "x".into(), kind: "folder".into(), path: dir.to_string_lossy().into_owned(), ..Default::default() }
    }

    async fn sync(lists: &Path, state: &Path, t: &Target) -> Report {
        let exts = vec!["md".to_string(), "txt".to_string()];
        run(Run { lists_dir: lists, exts: &exts, state_dir: state, target: t, force: false, progress: &|_, _, _| {}, on_token: &|_| {} })
            .await
            .unwrap()
    }

    fn put(p: &Path, rel: &str, s: &str) {
        let f = p.join(rel);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(f, s).unwrap();
        // make sure the next write gets a different mtime
        std::thread::sleep(std::time::Duration::from_millis(20));
    }

    #[test]
    fn two_way_folder_sync() {
        tauri::async_runtime::block_on(async {
            let (a, b, st) = (tmp("a"), tmp("b"), tmp("st"));
            let t = target(&b);
            put(&a, "one.md", "1");
            put(&a, "sub/two.md", "2");
            put(&b, "three.txt", "3");
            put(&b, "image.png", "x");
            let r = sync(&a, &st, &t).await;
            assert_eq!((r.uploaded, r.downloaded), (2, 1));
            assert_eq!(std::fs::read_to_string(b.join("sub/two.md")).unwrap(), "2");
            assert_eq!(std::fs::read_to_string(a.join("three.txt")).unwrap(), "3");
            assert!(!a.join("image.png").exists());

            // nothing changed: nothing to do
            let r = sync(&a, &st, &t).await;
            assert_eq!((r.uploaded, r.downloaded, r.deleted_local, r.deleted_remote), (0, 0, 0, 0));

            // edit on the remote side, delete on the local side
            put(&b, "one.md", "1 edited there");
            std::fs::remove_file(a.join("three.txt")).unwrap();
            let r = sync(&a, &st, &t).await;
            assert_eq!((r.downloaded, r.deleted_remote), (1, 1));
            assert_eq!(std::fs::read_to_string(a.join("one.md")).unwrap(), "1 edited there");
            assert!(!b.join("three.txt").exists());

            // both sides change the same list: merged task by task, no conflict copy
            put(&a, "sub/two.md", "- [ ] Tej\n- [ ] Vaj\n");
            sync(&a, &st, &t).await;
            put(&a, "sub/two.md", "- [x] Tej\n- [ ] Vaj\n");
            put(&b, "sub/two.md", "- [ ] Tej\n- [ ] Alma\n");
            let r = sync(&a, &st, &t).await;
            assert_eq!((r.conflicts.len(), r.merged.as_slice()), (0, &["sub/two.md".to_string()][..]));
            // ticked here, deleted (Vaj) and added (Alma) there
            for d in [&a, &b] {
                assert_eq!(std::fs::read_to_string(d.join("sub/two.md")).unwrap(), "- [x] Tej\n- [ ] Alma\n");
            }
            let r = sync(&a, &st, &t).await;
            assert_eq!((r.uploaded, r.downloaded, r.merged.len()), (0, 0, 0));

            // what is not text cannot be merged: a conflict copy keeps the other version
            std::fs::write(a.join("one.md"), b"\xff mine").unwrap();
            std::fs::write(b.join("one.md"), b"\xff theirs!").unwrap();
            let r = sync(&a, &st, &t).await;
            assert_eq!(r.conflicts.len(), 1);
            assert_eq!(std::fs::read(b.join("one.md")).unwrap(), b"\xff mine");
            assert_eq!(std::fs::read(a.join(&r.conflicts[0])).unwrap(), b"\xff theirs!");

            for d in [a, b, st] {
                let _ = std::fs::remove_dir_all(d);
            }
        });
    }

    #[test]
    fn mass_delete_is_stopped() {
        tauri::async_runtime::block_on(async {
            let (a, b, st) = (tmp("ma"), tmp("mb"), tmp("mst"));
            let t = target(&b);
            for i in 0..20 {
                put(&a, &format!("n{i}.md"), "x");
            }
            sync(&a, &st, &t).await;
            for i in 0..20 {
                std::fs::remove_file(b.join(format!("n{i}.md"))).unwrap();
            }
            let exts = vec!["md".to_string()];
            let res = run(Run { lists_dir: &a, exts: &exts, state_dir: &st, target: &t, force: false, progress: &|_, _, _| {}, on_token: &|_| {} }).await;
            assert!(res.unwrap_err().starts_with("SYNC_MASS_DELETE:20"));
            assert!(a.join("n0.md").exists());
            for d in [a, b, st] {
                let _ = std::fs::remove_dir_all(d);
            }
        });
    }

    #[test]
    fn stars_merge_between_machines() {
        tauri::async_runtime::block_on(async {
            let (a, c, b, sa, sc) = (tmp("sa"), tmp("sc"), tmp("sb"), tmp("ssa"), tmp("ssc"));
            let t = target(&b);
            put(&a, "x.md", "x");
            put(&a, "y.md", "y");
            crate::stars::set(&a, &[("x.md".into(), true)]).unwrap();
            sync(&a, &sa, &t).await;
            // the second machine stars another list before its first sync
            crate::stars::set(&c, &[("y.md".into(), true)]).unwrap();
            let r = sync(&c, &sc, &t).await;
            assert!(r.conflicts.is_empty());
            assert_eq!(crate::stars::list(&c), vec!["x.md", "y.md"]);
            // the first machine removes a star, the second gets it
            sync(&a, &sa, &t).await;
            assert_eq!(crate::stars::list(&a), vec!["x.md", "y.md"]);
            std::thread::sleep(std::time::Duration::from_millis(20));
            crate::stars::set(&a, &[("x.md".into(), false)]).unwrap();
            sync(&a, &sa, &t).await;
            sync(&c, &sc, &t).await;
            assert_eq!(crate::stars::list(&c), vec!["y.md"]);
            for d in [a, b, c, sa, sc] {
                let _ = std::fs::remove_dir_all(d);
            }
        });
    }

    #[test]
    fn colors_merge_between_machines() {
        tauri::async_runtime::block_on(async {
            let (a, c, b, sa, sc) = (tmp("ca"), tmp("cc"), tmp("cb"), tmp("csa"), tmp("csc"));
            let t = target(&b);
            put(&a, "x.md", "x");
            put(&a, "y.md", "y");
            crate::colors::set(&a, &[("x.md".into(), "red".into())]).unwrap();
            sync(&a, &sa, &t).await;
            // the second machine colours another list before its first sync
            crate::colors::set(&c, &[("y.md".into(), "blue".into())]).unwrap();
            let r = sync(&c, &sc, &t).await;
            assert!(r.conflicts.is_empty());
            let l = crate::colors::list(&c);
            assert_eq!((l["x.md"].as_str(), l["y.md"].as_str()), ("red", "blue"));
            // the first machine changes and removes colours, the second gets it
            sync(&a, &sa, &t).await;
            std::thread::sleep(std::time::Duration::from_millis(20));
            crate::colors::set(&a, &[("x.md".into(), "".into()), ("y.md".into(), "green".into())]).unwrap();
            sync(&a, &sa, &t).await;
            sync(&c, &sc, &t).await;
            assert_eq!(crate::colors::list(&c).into_iter().collect::<Vec<_>>(), vec![("y.md".to_string(), "green".to_string())]);
            // the stars file is left as it was
            assert!(crate::stars::list(&c).is_empty());
            for d in [a, b, c, sa, sc] {
                let _ = std::fs::remove_dir_all(d);
            }
        });
    }

    #[test]
    fn new_remote_place_starts_fresh() {
        tauri::async_runtime::block_on(async {
            let (a, b, c, st) = (tmp("fa"), tmp("fb"), tmp("fc"), tmp("fst"));
            put(&a, "keep.md", "k");
            sync(&a, &st, &target(&b)).await;
            // the same target id pointed at an empty folder must not delete local lists
            let moved = Target { id: target(&b).id, ..target(&c) };
            let r = sync(&a, &st, &moved).await;
            assert_eq!((r.deleted_local, r.uploaded), (0, 1));
            assert!(a.join("keep.md").exists());
            for d in [a, b, c, st] {
                let _ = std::fs::remove_dir_all(d);
            }
        });
    }
}
