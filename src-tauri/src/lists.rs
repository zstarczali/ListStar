//! The lists folder: listing, writing, creating, renaming and deleting lists
//! (Markdown files) and folders. Every path the UI sends is relative to the
//! lists folder (with `/` separators) and is checked to stay inside it.

use crate::settings::tr;
use serde::Serialize;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Held while a list is read, merged and written back: the app and the sync take turns.
pub static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Lists are Markdown files.
pub fn exts() -> Vec<String> {
    vec!["md".into()]
}

/// Names never listed or synced: hidden files, our temp files, OS litter.
pub fn ignored(name: &str) -> bool {
    name.starts_with('.')
        || name.starts_with('~')
        || name.ends_with(".tmp")
        || name.ends_with(".liststar-tmp")
        || name.eq_ignore_ascii_case("Thumbs.db")
        || name.eq_ignore_ascii_case("desktop.ini")
        || name == "Icon\r"
}

/// The hidden files synced with the lists: stars, colours, places.
pub const META_FILES: &[&str] = &[crate::stars::FILE, crate::colors::FILE, crate::places::FILE];

/// Is `rel` one of the synced hidden files?
pub fn is_meta(rel: &str) -> bool {
    crate::stars::is_file(rel) || crate::colors::is_file(rel) || crate::places::is_file(rel)
}

/// A path the remote listings skip (the stars and colours files are hidden but synced).
pub fn ignored_rel(rel: &str) -> bool {
    !is_meta(rel) && rel.split('/').any(ignored)
}

/// Is `name` a list (by extension)? `exts` empty = every file.
pub fn is_list(name: &str, exts: &[String]) -> bool {
    if ignored(name) {
        return false;
    }
    if exts.is_empty() {
        return true;
    }
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => exts.iter().any(|e| e.eq_ignore_ascii_case(ext)),
        _ => false,
    }
}

/// `root` + relative path, refusing `..`, absolute paths and drive prefixes.
pub fn safe_join(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.replace('\\', "/");
    let rel = rel.trim_matches('/');
    let mut out = root.to_path_buf();
    for part in Path::new(rel).components() {
        match part {
            Component::Normal(p) => out.push(p),
            Component::CurDir => {}
            _ => return Err(format!("{}: {rel}", tr("Érvénytelen útvonal", "Invalid path"))),
        }
    }
    Ok(out)
}

pub fn mtime_ms(m: &std::fs::Metadata) -> i64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0)
}

#[derive(Serialize, Clone, Debug)]
pub struct Entry {
    /// Relative path with `/` separators
    pub rel: String,
    pub dir: bool,
    pub size: u64,
    /// Modification time, ms since 1970
    pub mtime: i64,
}

/// Every folder and list under `root` (hidden ones skipped).
pub fn list(root: &Path, exts: &[String]) -> Result<Vec<Entry>, String> {
    if !root.is_dir() {
        std::fs::create_dir_all(root).map_err(|e| format!("{}: {e}", root.display()))?;
    }
    let mut out = vec![];
    walk(root, "", exts, &mut out, 0);
    Ok(out)
}

fn walk(dir: &Path, prefix: &str, exts: &[String], out: &mut Vec<Entry>, depth: u32) {
    if depth > 32 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if ignored(&name) {
            continue;
        }
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        let Ok(m) = e.metadata() else { continue };
        if ft.is_dir() {
            out.push(Entry { rel: rel.clone(), dir: true, size: 0, mtime: mtime_ms(&m) });
            walk(&e.path(), &rel, exts, out, depth + 1);
        } else if is_list(&name, exts) {
            out.push(Entry { rel, dir: false, size: m.len(), mtime: mtime_ms(&m) });
        }
    }
}

/// Bytes → text: UTF-8 (a BOM is dropped), else a lossy copy.
pub fn decode(buf: &[u8]) -> (String, bool) {
    let b = buf.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(buf);
    match std::str::from_utf8(b) {
        Ok(s) => (s.to_string(), false),
        Err(_) => (String::from_utf8_lossy(b).into_owned(), true),
    }
}

/// Writes through a temp file + rename, so a crash never leaves half a list.
pub fn write_atomic(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = path.with_file_name(format!(".{name}.liststar-tmp"));
    std::fs::write(&tmp, data).map_err(|e| format!("{}: {e}", path.display()))?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("{}: {e}", path.display()));
    }
    Ok(())
}

/// Characters not allowed in file names on Windows / macOS / Linux.
pub fn clean_name(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control() { '-' } else { c })
        .collect();
    s.trim().trim_end_matches('.').trim().chars().take(120).collect()
}

/// A path in `dir` named `stem.ext`, `stem 2.ext`, ... that does not exist yet.
pub fn unique(root: &Path, dir: &str, stem: &str, ext: &str) -> Result<String, String> {
    let dir = dir.trim_matches('/');
    for n in 1..10_000 {
        let name = if n == 1 { format!("{stem}{ext}") } else { format!("{stem} {n}{ext}") };
        let rel = if dir.is_empty() { name } else { format!("{dir}/{name}") };
        if !safe_join(root, &rel)?.exists() {
            return Ok(rel);
        }
    }
    Err(tr("Nem található szabad fájlnév.", "No free file name found."))
}

/// Creates an empty list with its name as heading and returns its path.
pub fn create(root: &Path, dir: &str, title: &str) -> Result<String, String> {
    let stem = clean_name(title);
    let stem = if stem.is_empty() { tr("Új lista", "New list") } else { stem };
    let rel = unique(root, dir, &stem, ".md")?;
    let title = if title.trim().is_empty() { &stem } else { title.trim() };
    write_atomic(&safe_join(root, &rel)?, format!("# {title}\n\n").as_bytes())?;
    Ok(rel)
}

pub fn create_dir(root: &Path, parent: &str, name: &str) -> Result<String, String> {
    let name = clean_name(name);
    if name.is_empty() {
        return Err(tr("Adj meg egy nevet.", "Enter a name."));
    }
    let parent = parent.trim_matches('/');
    let rel = if parent.is_empty() { name } else { format!("{parent}/{name}") };
    let p = safe_join(root, &rel)?;
    if p.exists() {
        return Err(format!("{}: {rel}", tr("Már létezik", "Already exists")));
    }
    std::fs::create_dir_all(&p).map_err(|e| format!("{rel}: {e}"))?;
    Ok(rel)
}

/// Renames or moves a list / folder (inside the lists folder).
pub fn rename(root: &Path, from: &str, to: &str) -> Result<(), String> {
    let a = safe_join(root, from)?;
    let b = safe_join(root, to)?;
    if a == b {
        return Ok(());
    }
    if b.starts_with(&a) {
        return Err(tr("Egy mappát nem lehet önmagába mozgatni.", "A folder cannot be moved into itself."));
    }
    // only the letter case changes: allowed on case-insensitive file systems
    let same_file = from.to_lowercase() == to.to_lowercase();
    if b.exists() && !same_file {
        return Err(format!("{}: {to}", tr("Már létezik", "Already exists")));
    }
    if let Some(parent) = b.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&a, &b).map_err(|e| format!("{from} → {to}: {e}"))
}

/// Moves a list or folder to the recycle bin.
pub fn delete(root: &Path, rel: &str) -> Result<(), String> {
    let p = safe_join(root, rel)?;
    if p == root {
        return Err(tr("A listák mappája nem törölhető.", "The lists folder cannot be deleted."));
    }
    to_trash(&p).map_err(|e| format!("{rel}: {e}"))
}

#[cfg(desktop)]
pub fn to_trash(p: &Path) -> Result<(), String> {
    trash::delete(p).map_err(|e| e.to_string())
}

/// Phones have no system recycle bin for files: deleted lists go to a "ListStar Trash"
/// folder next to the lists folder and are really removed after 30 days.
#[cfg(any(mobile, test))]
fn move_to_trash_dir(p: &Path, trash: &Path) -> Result<(), String> {
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    const KEEP: Duration = Duration::from_secs(30 * 24 * 3600);
    std::fs::create_dir_all(trash).map_err(|e| e.to_string())?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    // the name starts with the time of the deletion (the mtime is that of the last edit)
    for e in std::fs::read_dir(trash).map_err(|e| e.to_string())?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some(ms) = name.split('-').next().and_then(|t| t.parse::<u64>().ok()) else { continue };
        if now.saturating_sub(Duration::from_millis(ms)) > KEEP {
            let path = e.path();
            let _ = if path.is_dir() { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
        }
    }
    let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut ms = now.as_millis() as u64;
    let mut to = trash.join(format!("{ms}-{name}"));
    while to.exists() {
        ms += 1;
        to = trash.join(format!("{ms}-{name}"));
    }
    std::fs::rename(p, &to).map_err(|e| e.to_string())
}

#[cfg(mobile)]
static TRASH_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

#[cfg(mobile)]
pub fn set_trash_dir(dir: PathBuf) {
    let _ = TRASH_DIR.set(dir);
}

#[cfg(mobile)]
pub fn to_trash(p: &Path) -> Result<(), String> {
    move_to_trash_dir(p, TRASH_DIR.get().ok_or("no trash folder")?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_trash_keeps_and_expires() {
        let base = std::env::temp_dir().join(format!("liststar-trash-{}", std::process::id()));
        let trash = base.join("trash");
        std::fs::create_dir_all(&trash).unwrap();
        std::fs::write(trash.join("1000-old.md"), "old").unwrap();
        for text in ["one", "two"] {
            std::fs::write(base.join("a.md"), text).unwrap();
            move_to_trash_dir(&base.join("a.md"), &trash).unwrap();
        }
        assert!(!base.join("a.md").exists());
        assert!(!trash.join("1000-old.md").exists());
        assert_eq!(std::fs::read_dir(&trash).unwrap().count(), 2);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn create_uses_the_title() {
        let root = std::env::temp_dir().join(format!("liststar-new-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        assert_eq!(create(&root, "Otthon", "Mi kell?").unwrap(), "Otthon/Mi kell-.md");
        assert_eq!(create(&root, "Otthon", "Mi kell?").unwrap(), "Otthon/Mi kell- 2.md");
        assert_eq!(std::fs::read_to_string(root.join("Otthon/Mi kell-.md")).unwrap(), "# Mi kell?\n\n");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn safe_join_refuses_escapes() {
        let root = Path::new("/lists");
        assert!(safe_join(root, "a/b.md").is_ok());
        assert!(safe_join(root, "../x.md").is_err());
        assert!(safe_join(root, "a/../../x.md").is_err());
        assert_eq!(safe_join(root, "/a/b.md").unwrap(), Path::new("/lists/a/b.md"));
    }

    #[test]
    fn names_are_cleaned() {
        assert_eq!(clean_name("a/b:c?"), "a-b-c-");
        assert_eq!(clean_name("  hello.  "), "hello");
    }

}

