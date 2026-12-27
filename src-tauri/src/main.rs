#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod capture;
mod host;
mod settings;
mod sidecar;
#[cfg(test)]
mod tests;

use capture::Source;
use host::{Action, Host, Shared, View};
use settings::{Draft, Store};
use std::{sync::Arc, thread, time::Duration};
use tauri::{Emitter, Manager, State};

#[tauri::command]
fn snapshot(state: State<'_, Shared>) -> View {
    state.lock().unwrap().view.clone()
}

#[tauri::command]
fn dispatch(action: Action, state: State<'_, Shared>) -> Result<(), String> {
    state.lock().unwrap().action(action)
}

#[tauri::command]
fn list_windows() -> Result<Vec<Source>, String> {
    capture::windows()
}

#[tauri::command]
async fn test_connection(
    draft: Draft,
    state: State<'_, Shared>,
) -> Result<serde_json::Value, String> {
    let (id, results) = state.lock().unwrap().test(draft)?;
    let result =
        tauri::async_runtime::spawn_blocking(move || results.recv_timeout(Duration::from_secs(70)))
            .await
            .map_err(|_| "测试未完成")?;
    result.map_err(|error| {
        state.lock().unwrap().test_timeout(id);
        match error {
            std::sync::mpsc::RecvTimeoutError::Timeout => "测试超时，请检查网络后重试".into(),
            _ => "连接已中断，请重试".into(),
        }
    })
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_local_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let store = Store::open(&dir.join("preferences.sqlite3"))?;
            let handle = app.handle().clone();
            let host = Host::create(store, move |view| {
                let _ = handle.emit("session-update", view);
            })?;
            let weak = Arc::downgrade(&host);
            thread::spawn(move || loop {
                thread::sleep(Duration::from_millis(750));
                let Some(host) = weak.upgrade() else { break };
                host.lock().unwrap().tick();
            });
            app.manage(host);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            snapshot,
            dispatch,
            list_windows,
            test_connection
        ])
        .run(tauri::generate_context!())
        .expect("无法启动 Gaming Soul");
}
