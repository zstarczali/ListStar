const COMMANDS: &[&str] = &["apply", "status", "request", "position", "take_opened", "open_settings"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).android_path("android").ios_path("ios").build();
}
