//! Notifications of ListStar on Android and iOS: at a time (reminder, due date)
//! and on arriving at a place ("in the shop: what to buy"). The system watches
//! the clock and the position, so ListStar does not have to run.
//!
//! The UI hands over the whole plan every time something changes (`apply`); the
//! native side replaces what it had scheduled before. On a desktop every
//! command answers "not available".

use serde_json::Value;
use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Runtime,
};
#[cfg(mobile)]
use tauri::Manager;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_reminders);

#[cfg(mobile)]
struct Native<R: Runtime>(tauri::plugin::PluginHandle<R>);

#[cfg(mobile)]
async fn call<R: Runtime>(app: &AppHandle<R>, command: &str, args: Value) -> Result<Value, String> {
    let handle = app.state::<Native<R>>().0.clone();
    handle.run_mobile_plugin_async::<Value>(command, args).await.map_err(|e| e.to_string())
}

#[cfg(desktop)]
async fn call<R: Runtime>(_app: &AppHandle<R>, _command: &str, _args: Value) -> Result<Value, String> {
    Err("not available on this platform".into())
}

/// `plan`: { channel, dated: [{ key, at, title, body, rel }], places: [{ key, lat, lon, radius, title, body, rel }] }
#[tauri::command]
async fn apply<R: Runtime>(app: AppHandle<R>, plan: Value) -> Result<Value, String> {
    call(&app, "apply", plan).await
}

/// { notifications, location, background, services }: "granted" | "denied" | "prompt"; services: bool
#[tauri::command]
async fn status<R: Runtime>(app: AppHandle<R>) -> Result<Value, String> {
    call(&app, "status", serde_json::json!({})).await
}

/// Asks the user for "notifications" | "location" | "background"; answers like `status`.
#[tauri::command]
async fn request<R: Runtime>(app: AppHandle<R>, kind: String) -> Result<Value, String> {
    call(&app, "request", serde_json::json!({ "kind": kind })).await
}

/// { lat, lon, accuracy }
#[tauri::command]
async fn position<R: Runtime>(app: AppHandle<R>) -> Result<Value, String> {
    call(&app, "position", serde_json::json!({})).await
}

/// { rel }: the list of the notification that was tapped ("" = none); asked once.
#[tauri::command]
async fn take_opened<R: Runtime>(app: AppHandle<R>) -> Result<Value, String> {
    call(&app, "takeOpened", serde_json::json!({})).await
}

/// The system's settings page of the app (a refused permission can only be given there).
#[tauri::command]
async fn open_settings<R: Runtime>(app: AppHandle<R>) -> Result<Value, String> {
    call(&app, "openSettings", serde_json::json!({})).await
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("reminders")
        .invoke_handler(tauri::generate_handler![apply, status, request, position, take_opened, open_settings])
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            app.manage(Native(api.register_android_plugin("hu.liststar.reminders", "RemindersPlugin")?));
            #[cfg(target_os = "ios")]
            app.manage(Native(api.register_ios_plugin(init_plugin_reminders)?));
            #[cfg(desktop)]
            let _ = (app, api);
            Ok(())
        })
        .build()
}
