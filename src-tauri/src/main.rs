#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    harness_desktop::run(tauri::generate_context!(), "git-branch-manager");
}
