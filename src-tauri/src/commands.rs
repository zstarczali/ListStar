//! Tauri commands: everything the UI can ask from the backend.

use crate::settings::{tr, Settings, SettingsStore, Target};
use crate::{colors, dropbox, lists, onedrive, places, stars, sync, tasks};
use serde::Serialize;
use serde_json::json;
use std::path::{Path, PathBuf};
use tauri::{Emitter, State};

pub struct AppState {
    pub settings: SettingsStore,
    /// Documents/ListStar: the lists folder when none is set
    pub default_lists: PathBuf,
}

impl AppState {
    pub fn lists_dir(&self) -> PathBuf {
        let s = self.settings.get();
        let d = s.lists_dir.trim();
        if d.is_empty() { self.default_lists.clone() } else { PathBuf::from(d) }
    }
}

async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

// ───────────────────────────── settings ─────────────────────────────

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Settings {
    state.settings.get()
}

#[tauri::command]
pub fn save_settings(state: State<'_, AppState>, settings: Settings) -> Result<(), String> {
    // targets that were removed lose their sync state too
    let old = state.settings.get();
    for t in old.targets.iter().filter(|t| !settings.targets.iter().any(|n| n.id == t.id)) {
        sync::forget(&state.settings.dir(), &t.id);
    }
    state.settings.save(settings)
}

/// The UI tells the backend which language to use for its messages.
#[tauri::command]
pub fn set_ui_language(lang: String) {
    crate::settings::set_english(lang == "en");
}

// ───────────────────────────── lists ─────────────────────────────

#[tauri::command]
pub fn lists_dir(state: State<'_, AppState>) -> String {
    state.lists_dir().to_string_lossy().into_owned()
}

#[tauri::command]
pub fn default_lists_dir(state: State<'_, AppState>) -> String {
    state.default_lists.to_string_lossy().into_owned()
}

#[derive(Serialize)]
pub struct ListFile {
    pub rel: String,
    pub mtime: i64,
    /// The text as it was read: sent back by `save_list`, so changes made meanwhile are merged
    pub base: String,
    pub doc: tasks::Doc,
    /// Not UTF-8: shown, never written
    pub lossy: bool,
    /// `save_list`: the text of the `doc` that was sent (differs from `base` after a merge)
    pub ours: String,
}

#[derive(Serialize)]
pub struct Library {
    pub dirs: Vec<String>,
    pub lists: Vec<ListFile>,
    pub stars: Vec<String>,
    pub colors: std::collections::BTreeMap<String, String>,
    pub places: places::Places,
}

fn read_list(root: &Path, rel: &str) -> Result<ListFile, String> {
    let p = lists::safe_join(root, rel)?;
    let buf = std::fs::read(&p).map_err(|e| format!("{rel}: {e}"))?;
    let m = std::fs::metadata(&p).map_err(|e| e.to_string())?;
    let (base, lossy) = lists::decode(&buf);
    Ok(ListFile { rel: rel.into(), mtime: lists::mtime_ms(&m), doc: tasks::parse(&base), base, lossy, ours: String::new() })
}

/// Every folder and list with its tasks, the stars, colours and places.
#[tauri::command]
pub async fn load_library(state: State<'_, AppState>) -> Result<Library, String> {
    let root = state.lists_dir();
    blocking(move || {
        let mut lib = Library { dirs: vec![], lists: vec![], stars: stars::list(&root), colors: colors::list(&root), places: places::list(&root) };
        for e in lists::list(&root, &lists::exts())? {
            if e.dir {
                lib.dirs.push(e.rel);
            } else if let Ok(l) = read_list(&root, &e.rel) {
                lib.lists.push(l);
            }
        }
        Ok(lib)
    })
    .await
}

/// Saves the tasks of a list. When the file is no longer the `base` the UI
/// started from (the sync or another program wrote it), the two are merged.
/// Returns the list as it is on the disk now.
#[tauri::command]
pub async fn save_list(state: State<'_, AppState>, rel: String, base: String, doc: tasks::Doc) -> Result<ListFile, String> {
    let root = state.lists_dir();
    blocking(move || {
        let _g = lists::WRITE.lock().unwrap();
        let p = lists::safe_join(&root, &rel)?;
        let ours = tasks::render(&doc);
        let text = match std::fs::read(&p) {
            Ok(buf) => {
                let (disk, lossy) = lists::decode(&buf);
                if lossy {
                    return Err(tr("A fájl nem UTF-8 szöveg, ezért nem módosítható.", "The file is not UTF-8 text, so it cannot be changed."));
                }
                if disk == base { ours.clone() } else { tasks::merge_text(&base, &ours, &disk) }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => ours.clone(),
            Err(e) => return Err(format!("{rel}: {e}")),
        };
        lists::write_atomic(&p, text.as_bytes())?;
        Ok(ListFile { ours, ..read_list(&root, &rel)? })
    })
    .await
}

#[tauri::command]
pub async fn create_list(state: State<'_, AppState>, dir: String, title: String) -> Result<String, String> {
    let root = state.lists_dir();
    blocking(move || lists::create(&root, &dir, &title)).await
}

#[tauri::command]
pub async fn create_folder(state: State<'_, AppState>, parent: String, name: String) -> Result<String, String> {
    let root = state.lists_dir();
    blocking(move || lists::create_dir(&root, &parent, &name)).await
}

/// `rel` when it is `from` or inside it, with `from` replaced by `to`.
fn moved(rel: &str, from: &str, to: &str) -> Option<String> {
    let rest = rel.strip_prefix(from)?;
    (rest.is_empty() || rest.starts_with('/')).then(|| format!("{to}{rest}"))
}

/// The star, colour and places of a list (or of every list in a folder) follow
/// it to its new path; `to` = None: the list was deleted.
fn retarget(root: &Path, from: &str, to: Option<&str>) -> Result<(), String> {
    let target = |rel: &str| moved(rel, from, to.unwrap_or(""));
    let (mut st, mut co, mut pl) = (vec![], vec![], vec![]);
    for rel in stars::list(root) {
        if let Some(n) = target(&rel) {
            st.push((rel, false));
            if to.is_some() { st.push((n, true)); }
        }
    }
    for (rel, c) in colors::list(root) {
        if let Some(n) = target(&rel) {
            co.push((rel, String::new()));
            if to.is_some() { co.push((n, c)); }
        }
    }
    for (rel, l) in places::list(root).links {
        if let Some(n) = target(&rel) {
            pl.push((rel, vec![]));
            if to.is_some() { pl.push((n, l.places)); }
        }
    }
    stars::set(root, &st)?;
    colors::set(root, &co)?;
    places::link(root, &pl)?;
    Ok(())
}

/// Renames or moves a list / folder. The heading of a list follows its file
/// name: `title` is the name as it was typed (None = moved only).
#[tauri::command]
pub async fn rename_entry(state: State<'_, AppState>, from: String, to: String, title: Option<String>) -> Result<(), String> {
    let root = state.lists_dir();
    blocking(move || {
        let _g = lists::WRITE.lock().unwrap();
        lists::rename(&root, &from, &to)?;
        if from != to {
            retarget(&root, &from, Some(&to))?;
        }
        if let Some(title) = title.filter(|_| to.ends_with(".md")) {
            let mut l = read_list(&root, &to)?;
            if !l.lossy && !l.doc.title.is_empty() && l.doc.title != title {
                l.doc.title = title;
                lists::write_atomic(&lists::safe_join(&root, &to)?, tasks::render(&l.doc).as_bytes())?;
            }
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn delete_entry(state: State<'_, AppState>, rel: String) -> Result<(), String> {
    let root = state.lists_dir();
    blocking(move || {
        lists::delete(&root, &rel)?;
        retarget(&root, &rel, None)
    })
    .await
}

/// A free file name for a list called `title` in folder `dir`.
#[tauri::command]
pub fn list_path_for(dir: String, title: String) -> Result<String, String> {
    let name = lists::clean_name(&title);
    if name.is_empty() {
        return Err(tr("Adj meg egy nevet.", "Enter a name."));
    }
    Ok(if dir.is_empty() { format!("{name}.md") } else { format!("{dir}/{name}.md") })
}

/// Absolute path of a list or folder (for "show in folder" / "open with").
#[tauri::command]
pub fn entry_path(state: State<'_, AppState>, rel: String) -> Result<String, String> {
    lists::safe_join(&state.lists_dir(), &rel).map(|p| p.to_string_lossy().into_owned())
}

/// `changes`: `[path, starred]` pairs; returns the starred lists after it.
#[tauri::command]
pub async fn stars_set(state: State<'_, AppState>, changes: Vec<(String, bool)>) -> Result<Vec<String>, String> {
    let root = state.lists_dir();
    blocking(move || stars::set(&root, &changes)).await
}

/// `changes`: `[path, colour]` pairs ("" = none); returns the coloured lists after it.
#[tauri::command]
pub async fn colors_set(state: State<'_, AppState>, changes: Vec<(String, String)>) -> Result<std::collections::BTreeMap<String, String>, String> {
    let root = state.lists_dir();
    blocking(move || colors::set(&root, &changes)).await
}

/// Adds or changes a place; `place` = null deletes it.
#[tauri::command]
pub async fn place_set(state: State<'_, AppState>, id: String, place: Option<places::Place>) -> Result<places::Places, String> {
    let root = state.lists_dir();
    blocking(move || places::set_place(&root, &id, place)).await
}

#[tauri::command]
pub async fn place_link(state: State<'_, AppState>, rel: String, ids: Vec<String>) -> Result<places::Places, String> {
    let root = state.lists_dir();
    blocking(move || places::link(&root, &[(rel, ids)])).await
}

// ───────────────────────────── sync ─────────────────────────────

fn find_target(s: &Settings, id: &str) -> Result<Target, String> {
    s.targets.iter().find(|t| t.id == id).cloned().ok_or_else(|| tr("Ismeretlen szinkron cél.", "Unknown sync target."))
}

/// Syncs the lists with target `id`. Progress: `sync-progress` events.
#[tauri::command]
pub async fn sync_run(app: tauri::AppHandle, state: State<'_, AppState>, id: String, force: Option<bool>) -> Result<sync::Report, String> {
    let s = state.settings.get();
    let target = find_target(&s, &id)?;
    let lists_dir = state.lists_dir();
    let exts = lists::exts();
    let state_dir = state.settings.dir();
    let store = &state.settings;
    let progress = |done: usize, total: usize, file: &str| {
        let _ = app.emit("sync-progress", json!({ "id": id, "done": done, "total": total, "file": file }));
    };
    let old = target.refresh_token.clone();
    let tid = target.id.clone();
    let on_token = move |new: &str| store.rotate_token(&tid, &old, new);
    sync::run(sync::Run {
        lists_dir: &lists_dir,
        exts: &exts,
        state_dir: &state_dir,
        target: &target,
        force: force.unwrap_or(false),
        progress: &progress,
        on_token: &on_token,
    })
    .await
}

#[tauri::command]
pub fn sync_info(state: State<'_, AppState>) -> Vec<sync::Info> {
    sync::info(&state.settings.dir(), &state.settings.get().targets)
}

#[derive(Serialize)]
pub struct TestResult {
    pub files: usize,
    pub lists: usize,
}

/// Settings → Sync → Test: connects with the values in the dialog and lists the remote files.
#[tauri::command]
pub async fn target_test(target: Target) -> Result<TestResult, String> {
    let exts = lists::exts();
    let remote = crate::remote::Remote::open(&target, &|_| {}).await?;
    let list = remote.list().await?;
    let count = list.iter().filter(|f| lists::is_list(f.rel.rsplit('/').next().unwrap_or(&f.rel), &exts)).count();
    Ok(TestResult { files: list.len(), lists: count })
}

#[tauri::command]
pub async fn onedrive_device_start(client_id: String) -> Result<onedrive::DeviceCode, String> {
    onedrive::device_start(&client_id).await
}

#[tauri::command]
pub async fn onedrive_device_poll(client_id: String, device_code: String) -> Result<onedrive::SignIn, String> {
    onedrive::device_poll(&client_id, &device_code).await
}

#[tauri::command]
pub fn dropbox_auth_start(app_key: String) -> Result<dropbox::AuthStart, String> {
    dropbox::auth_start(&app_key)
}

#[tauri::command]
pub async fn dropbox_auth_finish(app_key: String, code: String, verifier: String) -> Result<dropbox::SignIn, String> {
    dropbox::auth_finish(&app_key, &code, &verifier).await
}

#[derive(Serialize)]
pub struct CloudFolder {
    pub name: String,
    pub path: String,
}

/// Folders of the installed cloud clients (OneDrive, Dropbox, Google Drive, iCloud).
#[tauri::command]
pub fn detect_cloud_folders() -> Vec<CloudFolder> {
    let mut out: Vec<CloudFolder> = vec![];
    let mut add = |name: &str, p: PathBuf| {
        if p.is_dir() && !out.iter().any(|c| Path::new(&c.path) == p) {
            out.push(CloudFolder { name: name.to_string(), path: p.to_string_lossy().into_owned() });
        }
    };
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    for (var, name) in [("OneDriveConsumer", "OneDrive"), ("OneDriveCommercial", "OneDrive (business)"), ("OneDrive", "OneDrive")] {
        if let Some(p) = std::env::var_os(var) {
            add(name, PathBuf::from(p));
        }
    }
    // Dropbox writes its folders to info.json
    let mut infos = vec![];
    for var in ["APPDATA", "LOCALAPPDATA"] {
        if let Some(p) = std::env::var_os(var) {
            infos.push(PathBuf::from(p).join("Dropbox").join("info.json"));
        }
    }
    if let Some(h) = &home {
        infos.push(h.join(".dropbox").join("info.json"));
    }
    for f in infos {
        if let Some(v) = std::fs::read_to_string(&f).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()) {
            for (k, label) in [("personal", "Dropbox"), ("business", "Dropbox (business)")] {
                if let Some(p) = v[k]["path"].as_str() {
                    add(label, PathBuf::from(p));
                }
            }
        }
    }
    if let Some(h) = &home {
        add("Dropbox", h.join("Dropbox"));
        add("iCloud Drive", h.join("iCloudDrive"));
        add("iCloud Drive", h.join("Library").join("Mobile Documents").join("com~apple~CloudDocs"));
        // macOS: File Provider folders (OneDrive-…, Dropbox, GoogleDrive-…)
        if let Ok(rd) = std::fs::read_dir(h.join("Library").join("CloudStorage")) {
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().into_owned();
                let label = if n.starts_with("GoogleDrive") { "Google Drive" } else if n.starts_with("OneDrive") { "OneDrive" } else if n.starts_with("Dropbox") { "Dropbox" } else { continue };
                let p = e.path();
                let my = p.join("My Drive");
                add(label, if my.is_dir() { my } else { p });
            }
        }
    }
    // Windows: Google Drive for desktop mounts a drive letter with "My Drive"
    #[cfg(windows)]
    for letter in b'D'..=b'Z' {
        for name in ["My Drive", "Saját meghajtó"] {
            add("Google Drive", PathBuf::from(format!("{}:\\{name}", letter as char)));
        }
    }
    out
}

// ───────────────────────────── shell helpers ─────────────────────────────

#[cfg(desktop)]
use std::process::Command as Proc;

#[cfg(desktop)]
fn spawn(cmd: &mut Proc) -> Result<(), String> {
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

// The UI does not offer these two on a phone: other apps cannot see the lists folder.
#[cfg(mobile)]
fn not_on_mobile() -> Result<(), String> {
    Err(tr("Ez a funkció mobilon nem érhető el.", "This feature is not available on mobile."))
}

#[cfg(mobile)]
#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    let _ = path;
    not_on_mobile()
}

#[cfg(mobile)]
#[tauri::command]
pub fn open_file(path: String) -> Result<(), String> {
    let _ = path;
    not_on_mobile()
}

/// Shows a file (selected) or a folder in the system file manager.
#[cfg(desktop)]
#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    let is_file = Path::new(&path).is_file();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // explorer.exe has its own parser: the quotes must wrap only the path
        let p = path.replace('/', "\\");
        let mut cmd = Proc::new("explorer");
        if is_file { cmd.raw_arg(format!("/select,\"{p}\"")) } else { cmd.raw_arg(format!("\"{p}\"")) };
        spawn(&mut cmd)
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Proc::new("open");
        if is_file { cmd.args(["-R", &path]) } else { cmd.arg(&path) };
        spawn(&mut cmd)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let dir = if is_file { Path::new(&path).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or(path) } else { path };
        spawn(Proc::new("xdg-open").arg(dir))
    }
}

/// Opens a file with its default application.
#[cfg(desktop)]
#[tauri::command]
pub fn open_file(path: String) -> Result<(), String> {
    #[cfg(windows)]
    return spawn(Proc::new("explorer").arg(path.replace('/', "\\")));
    #[cfg(target_os = "macos")]
    return spawn(Proc::new("open").arg(&path));
    #[cfg(not(any(windows, target_os = "macos")))]
    return spawn(Proc::new("xdg-open").arg(&path));
}

/// Opens a web page in the default browser (http(s) only).
#[tauri::command]
pub fn open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) || url.chars().any(|c| c.is_whitespace() || c == '"') {
        return Err(tr("Érvénytelen webcím.", "Invalid web address."));
    }
    #[cfg(mobile)]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
    }
    #[cfg(desktop)]
    {
        let _ = app;
        open_url_desktop(&url)
    }
}

#[cfg(desktop)]
fn open_url_desktop(url: &str) -> Result<(), String> {
    #[cfg(windows)]
    return spawn(Proc::new("rundll32").args(["url.dll,FileProtocolHandler", url]));
    #[cfg(target_os = "macos")]
    return spawn(Proc::new("open").arg(url));
    #[cfg(not(any(windows, target_os = "macos")))]
    return spawn(Proc::new("xdg-open").arg(url));
}

#[tauri::command]
pub fn exe_path() -> String {
    std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

// ───────────────────────────── about ─────────────────────────────

#[derive(Serialize)]
pub struct AppInfo {
    pub version: String,
    pub tauri: String,
    pub settings_path: String,
    pub lists_dir: String,
    pub os: String,
    pub exe: String,
}

#[tauri::command]
pub fn app_info(state: State<'_, AppState>) -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        tauri: tauri::VERSION.to_string(),
        settings_path: state.settings.path.to_string_lossy().into_owned(),
        lists_dir: state.lists_dir().to_string_lossy().into_owned(),
        os: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
        exe: exe_path(),
    }
}

// ───────────────────────────── splash screen / window ─────────────────────────────

#[cfg(desktop)]
static SPLASH_DONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// What is remembered of the main window: everything but the visibility
/// (the main window must stay hidden until the splash is over).
#[cfg(desktop)]
pub fn window_state_flags() -> tauri_plugin_window_state::StateFlags {
    tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE
}

/// How long the splash screen is shown; the main window appears after it.
#[cfg(desktop)]
pub const SPLASH_TIME: std::time::Duration = std::time::Duration::from_millis(2200);

/// Creates the main window (hidden: `create: false` + `visible: false` in
/// tauri.conf.json), after the splash: two WebView2 windows created at the
/// same moment sometimes left the main one without a page.
#[cfg(desktop)]
pub fn create_main_window(app: &tauri::AppHandle) -> Result<(), String> {
    let cfg = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .ok_or("no 'main' window in tauri.conf.json")?;
    tauri::WebviewWindowBuilder::from_config(app, &cfg)
        .and_then(|b| b.build())
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Shows the main window and closes the splash (only the first call counts).
#[cfg(desktop)]
pub fn finish_splash(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Some(main) = app.get_webview_window("main") else {
        return; // keep the splash: closing the last window would quit the app
    };
    if SPLASH_DONE.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let _ = main.show();
    {
        use tauri_plugin_window_state::WindowExt;
        let _ = main.restore_state(window_state_flags());
    }
    let _ = main.set_focus();
    if let Some(splash) = app.get_webview_window("splashscreen") {
        let _ = splash.close();
    }
}

/// Zoom of the whole page (Ctrl + / Ctrl - / Ctrl 0, Ctrl + mouse wheel).
#[tauri::command]
pub fn set_zoom(window: tauri::WebviewWindow, scale: f64) -> Result<(), String> {
    #[cfg(desktop)]
    return window.set_zoom(scale.clamp(0.5, 3.0)).map_err(|e| e.to_string());
    #[cfg(mobile)]
    {
        let _ = (window, scale);
        Ok(())
    }
}

/// Text on the system clipboard (read here: navigator.clipboard.readText()
/// makes the WebView ask the user for permission).
#[tauri::command]
pub fn clipboard_text() -> Result<String, String> {
    #[cfg(desktop)]
    return arboard::Clipboard::new().and_then(|mut c| c.get_text()).map_err(|e| e.to_string());
    // a phone has its own cut / copy / paste menu
    #[cfg(mobile)]
    Err("not supported".into())
}

#[cfg(desktop)]
pub fn save_window_state(app: &tauri::AppHandle) {
    use tauri_plugin_window_state::AppHandleExt;
    let _ = app.save_window_state(window_state_flags());
}

/// Saves the window state shortly after the last move/resize.
#[cfg(desktop)]
pub fn save_window_state_later(app: &tauri::AppHandle) {
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static LAST: AtomicU64 = AtomicU64::new(0);
    static PENDING: AtomicBool = AtomicBool::new(false);
    let now = || SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    LAST.store(now(), Ordering::SeqCst);
    if PENDING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        while now().saturating_sub(LAST.load(Ordering::SeqCst)) < 1000 {
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        PENDING.store(false, Ordering::SeqCst);
        let main = app.clone();
        let _ = app.run_on_main_thread(move || save_window_state(&main));
    });
}
