use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, PhysicalPosition};

#[cfg(all(feature = "desktop", target_os = "macos"))]
#[allow(deprecated)]
use cocoa::{
    appkit::{NSView, NSWindow},
    base::{id, NO, YES},
    foundation::{NSPoint, NSRect, NSSize},
};
#[cfg(all(feature = "desktop", target_os = "macos"))]
use objc::{msg_send, sel, sel_impl};

#[cfg(all(feature = "desktop", target_os = "windows"))]
use crate::window_animation;

#[cfg(feature = "desktop")]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopDownloadProgress {
    state: String,
    stage: String,
    total: usize,
    completed: usize,
    percent: u64,
}

#[cfg(feature = "desktop")]
static PROGRESS_OVERLAY_DISMISSED: AtomicBool = AtomicBool::new(false);
/// Set when the start page has mounted and applied its window shape.
#[cfg(feature = "desktop")]
static START_WINDOW_PAGE_READY: AtomicBool = AtomicBool::new(false);

#[cfg(feature = "desktop")]
pub(crate) fn start_window_page_ready() -> bool {
    START_WINDOW_PAGE_READY.load(Ordering::Relaxed)
}

#[cfg(feature = "desktop")]
static LAUNCH_SELECTION: Mutex<Option<serde_json::Value>> = Mutex::new(None);

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn get_launch_selection() -> Result<Option<serde_json::Value>, String> {
    Ok(LAUNCH_SELECTION.lock().map_err(|error| error.to_string())?.clone())
}

#[cfg(feature = "desktop")]
fn should_show_progress_overlay(active: bool, enabled: bool, dismissed: bool) -> bool {
    active && enabled && !dismissed
}

#[cfg(feature = "desktop")]
pub(crate) fn position_progress_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let Some(monitor) = window.current_monitor()? else {
        return Ok(());
    };
    let monitor_position = monitor.position();
    let monitor_size = monitor.size();
    let window_size = window.outer_size()?;
    let x = monitor_position.x
        + monitor_size
            .width
            .saturating_sub(window_size.width)
            .saturating_sub(18) as i32;
    let y = monitor_position.y + 18;
    window.set_position(PhysicalPosition::new(x, y))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn sync_download_progress(
    progress: DesktopDownloadProgress,
    progress_overlay_enabled: bool,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let percent = progress.percent.min(100);
    let active = matches!(progress.state.as_str(), "queued" | "running" | "cancelling");

    if !active || !progress_overlay_enabled {
        PROGRESS_OVERLAY_DISMISSED.store(false, Ordering::Relaxed);
    }

    if let Some(main) = app.get_webview_window("main") {
        let status = match progress.state.as_str() {
            "queued" => tauri::window::ProgressBarStatus::Indeterminate,
            "cancelling" => tauri::window::ProgressBarStatus::Paused,
            "failed" => tauri::window::ProgressBarStatus::Error,
            "running" => tauri::window::ProgressBarStatus::Normal,
            _ => tauri::window::ProgressBarStatus::None,
        };
        main.set_progress_bar(tauri::window::ProgressBarState {
            status: Some(status),
            progress: Some(percent),
        })
        .map_err(|error| error.to_string())?;
    }

    if let Some(window) = app.get_webview_window("progress") {
        window
            .emit("download-progress", progress)
            .map_err(|error| error.to_string())?;
        let visible = window.is_visible().unwrap_or(false);
        if should_show_progress_overlay(
            active,
            progress_overlay_enabled,
            PROGRESS_OVERLAY_DISMISSED.load(Ordering::Relaxed),
        ) {
            // Re-showing an already visible overlay on every progress tick made
            // macOS re-key the always-on-top window, so the main window looked
            // inactive roughly one second after it was clicked. Only change
            // visibility on a real transition and restore main's focus when the
            // overlay became key.
            if !visible {
                let main_was_focused = app
                    .get_webview_window("main")
                    .and_then(|main| main.is_focused().ok())
                    .unwrap_or(false);
                window.show().map_err(|error| error.to_string())?;
                if main_was_focused {
                    if let Some(main) = app.get_webview_window("main") {
                        let _ = main.set_focus();
                    }
                }
            }
        } else if visible {
            window.hide().map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn dismiss_progress_overlay(app: tauri::AppHandle) -> Result<(), String> {
    PROGRESS_OVERLAY_DISMISSED.store(true, Ordering::Relaxed);
    if let Some(window) = app.get_webview_window("progress") {
        window.hide().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn show_main_window(
    app: tauri::AppHandle,
    mode: Option<String>,
    project_dir: Option<String>,
) -> Result<(), String> {
    let Some(window) = app.get_webview_window("main") else {
        return Err("main window is unavailable".into());
    };
    let selection = if mode.is_some() {
        let selection = serde_json::json!({
            "mode": "project",
            "projectDir": project_dir.unwrap_or_default(),
            "selectionId": uuid::Uuid::new_v4().to_string(),
        });
        *LAUNCH_SELECTION.lock().map_err(|error| error.to_string())? = Some(selection.clone());
        Some(selection)
    } else { None };
    // macOS: activate the application so the window truly comes to the front.
    #[cfg(target_os = "macos")]
    app.show().map_err(|error| error.to_string())?;
    #[cfg(target_os = "windows")]
    let revealing = !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false);
    window.show().map_err(|error| error.to_string())?;
    window.unminimize().map_err(|error| error.to_string())?;
    #[cfg(target_os = "windows")]
    if revealing {
        // A hidden WebView2 can keep its 1x1 compositor surface even though its
        // document already has the full client size. Resize only the WebView.
        let size = window.inner_size().map_err(|error| error.to_string())?;
        if size.width > 1 && size.height > 0 {
            let view: &tauri::Webview = window.as_ref();
            view.set_size(tauri::PhysicalSize::new(size.width - 1, size.height))
                .and_then(|_| view.set_size(size))
                .map_err(|error| error.to_string())?;
        }
    }
    window.set_focus().map_err(|error| error.to_string())?;
    // 保存本次选择，主窗口重新加载时也可以读取同一份选择。
    if let Some(selection) = selection {
        window.emit("launch-selection", selection).map_err(|error| error.to_string())?;
    }
    if let Some(start) = app.get_webview_window("start") {
        let _ = start.hide();
    }
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
#[allow(deprecated)]
pub(crate) async fn reveal_start_window(app: tauri::AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window("start") else {
        return Err("start window is unavailable".into());
    };

    #[cfg(target_os = "windows")]
    {
        let expansion = start_window_thread(&window, |hwnd| {
            window_animation::WindowExpansion::capture(hwnd, 900.0, 600.0)
        }).await?;
        loop {
            let finished = start_window_thread(&window, move |hwnd| expansion.advance(hwnd)).await?;
            if finished {
                break;
            }
            tokio::time::sleep(Duration::from_millis(8)).await;
        }
        window.set_focus().map_err(|error| error.to_string())?;
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        reveal_start_window_on_platform(&window).await
    }
}

#[cfg(all(feature = "desktop", not(target_os = "windows")))]
#[allow(deprecated)]
async fn reveal_start_window_on_platform(window: &tauri::WebviewWindow) -> Result<(), String> {
    // The start window opens as a compact landing surface. Preserve the
    // position where the user left it and expand around that frame's center.
    // Calling center() here would teleport a moved window before the animation
    // even began; updating a deterministic position alongside each size keeps
    // the expansion local and avoids that jump.
    let scale = window.scale_factor().map_err(|error| error.to_string())?;
    let current_position = window.outer_position().map_err(|error| error.to_string())?;
    let current_outer_size = window.outer_size().map_err(|error| error.to_string())?;
    let target_width = 900.0;
    let target_height = 600.0;
    let anchor_x = f64::from(current_position.x) + f64::from(current_outer_size.width) / 2.0;
    let anchor_y = f64::from(current_position.y) + f64::from(current_outer_size.height) / 2.0;
    let monitor = window.current_monitor().map_err(|error| error.to_string())?;
    let monitor_bounds = monitor.map(|value| (*value.position(), *value.size()));

    #[cfg(target_os = "macos")]
    {
        // AppKit's animated setFrame moves the origin but applies the size
        // change in one step, so drive the expansion frame by frame instead:
        // every step issues a single atomic native frame change (position and
        // size in one call), which keeps the window anchored on its center and
        // removes the grow-then-snap shake of separate size/position calls.
        let current = window.inner_size().map_err(|error| error.to_string())?;
        let start_width = (f64::from(current.width) / scale).max(560.0);
        let start_height = (f64::from(current.height) / scale).max(340.0);
        let current_x = f64::from(current_position.x);
        let current_y = f64::from(current_position.y);
        let (frame_sender, frame_receiver) = std::sync::mpsc::channel::<NSRect>();
        window
            .with_webview(move |webview| unsafe {
                let native_window = webview.ns_window() as id;
                let frame: NSRect = msg_send![native_window, frame];
                let _ = frame_sender.send(frame);
            })
            .map_err(|error| error.to_string())?;
        let base_frame = frame_receiver
            .recv_timeout(Duration::from_secs(2))
            .map_err(|error| error.to_string())?;
        for step in 1..=40 {
            let progress = step as f64 / 40.0;
            let eased = 1.0 - (1.0 - progress).powi(3);
            let width = start_width + (target_width - start_width) * eased;
            let height = start_height + (target_height - start_height) * eased;
            let step_width = width * scale;
            let step_height = height * scale;
            let mut position_x = anchor_x - step_width / 2.0;
            let mut position_y = anchor_y - step_height / 2.0;
            if let Some((monitor_position, monitor_size)) = monitor_bounds {
                let min_x = f64::from(monitor_position.x);
                let min_y = f64::from(monitor_position.y);
                let max_x = min_x + f64::from(monitor_size.width) - step_width;
                let max_y = min_y + f64::from(monitor_size.height) - step_height;
                position_x = position_x.clamp(min_x, max_x.max(min_x));
                position_y = position_y.clamp(min_y, max_y.max(min_y));
            }
            // AppKit frames are in points with a bottom-left origin: the left
            // edge follows the top-left delta, and the bottom edge sits one
            // (new) height below the displaced top edge.
            let frame = NSRect::new(
                NSPoint::new(
                    base_frame.origin.x + (position_x - current_x) / scale,
                    base_frame.origin.y + base_frame.size.height - (position_y - current_y) / scale - height,
                ),
                NSSize::new(width, height),
            );
            window
                .with_webview(move |webview| unsafe {
                    let native_window = webview.ns_window() as id;
                    let _: () = msg_send![native_window, setFrame: frame display: NO animate: NO];
                })
                .map_err(|error| error.to_string())?;
            tokio::time::sleep(Duration::from_millis(6)).await;
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let current = window.inner_size().map_err(|error| error.to_string())?;
        let start_width = (f64::from(current.width) / scale).max(560.0);
        let start_height = (f64::from(current.height) / scale).max(340.0);
        for step in 1..=16 {
            let progress = step as f64 / 16.0;
            let eased = 1.0 - (1.0 - progress).powi(3);
            let width = start_width + (target_width - start_width) * eased;
            let height = start_height + (target_height - start_height) * eased;
            let step_width = width * scale;
            let step_height = height * scale;
            let mut position_x = anchor_x - step_width / 2.0;
            let mut position_y = anchor_y - step_height / 2.0;
            if let Some((monitor_position, monitor_size)) = monitor_bounds {
                let min_x = f64::from(monitor_position.x);
                let min_y = f64::from(monitor_position.y);
                let max_x = min_x + f64::from(monitor_size.width) - step_width;
                let max_y = min_y + f64::from(monitor_size.height) - step_height;
                position_x = position_x.clamp(min_x, max_x.max(min_x));
                position_y = position_y.clamp(min_y, max_y.max(min_y));
            }
            window
                .set_size(tauri::LogicalSize::new(width, height))
                .map_err(|error| error.to_string())?;
            window
                .set_position(PhysicalPosition::new(position_x.round() as i32, position_y.round() as i32))
                .map_err(|error| error.to_string())?;
            tokio::time::sleep(Duration::from_millis(16)).await;
        }
    }

    window.set_focus().map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(all(feature = "desktop", target_os = "windows"))]
async fn start_window_thread<T: Send + 'static>(
    window: &tauri::WebviewWindow,
    operation: impl FnOnce(windows::Win32::Foundation::HWND) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let target = window.clone();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    window.run_on_main_thread(move || {
        if sender.is_closed() {
            return;
        }
        let result = target.hwnd()
            .map_err(|error| error.to_string())
            .and_then(operation);
        let _ = sender.send(result);
    }).map_err(|error| error.to_string())?;
    receiver.await.map_err(|error| error.to_string())?
}

/// Called by the start page once it has mounted. The window stays hidden until
/// then: shown earlier, a slow first load (Vite in dev mode) leaves an empty
/// transparent frame with only Windows' native title strip visible.
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn configure_start_window(app: tauri::AppHandle, radius: Option<f64>, continuous: Option<bool>) -> Result<(), String> {
    apply_start_window_shape(&app, radius, continuous)?;
    if !START_WINDOW_PAGE_READY.swap(true, Ordering::Relaxed) {
        if let Some(window) = app.get_webview_window("start") {
            if !window.is_visible().unwrap_or(true) {
                window.show().map_err(|error| error.to_string())?;
                let _ = window.set_focus();
                // Shaping is skipped while WebView2 reports a tiny client area,
                // so apply it again now that the window is on screen.
                #[cfg(target_os = "windows")]
                if let Ok(hwnd) = window.hwnd() {
                    let _ = crate::start_window_shape::update(hwnd);
                }
            }
        }
    }
    Ok(())
}

#[cfg(feature = "desktop")]
#[allow(deprecated, unexpected_cfgs)]
pub(crate) fn apply_start_window_shape(app: &tauri::AppHandle, radius: Option<f64>, continuous: Option<bool>) -> Result<(), String> {
    let Some(window) = app.get_webview_window("start") else {
        return Err("start window is unavailable".into());
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = window;

    // Apply this to both the native HWND and the WebView2 controller. CSS
    // transparency alone cannot clear WebView2's opaque default canvas.
    #[cfg(target_os = "windows")]
    window
        .set_background_color(Some(tauri::window::Color(0, 0, 0, 0)))
        .map_err(|error| error.to_string())?;

    #[cfg(target_os = "windows")]
    crate::start_window_shape::configure(window.hwnd().map_err(|error| error.to_string())?, radius, continuous)?;

    #[cfg(not(target_os = "windows"))]
    let _ = (radius, continuous);

    #[cfg(target_os = "macos")]
    window
        .with_webview(|webview| unsafe {
            let native_window = webview.ns_window() as id;
            let content_view = native_window.contentView();
            content_view.setWantsLayer(YES);
            let layer: id = msg_send![content_view, layer];
            if !layer.is_null() {
                let _: () = msg_send![layer, setCornerRadius: 32.0_f64];
                let _: () = msg_send![layer, setMasksToBounds: YES];
            }
        })
        .map_err(|error| error.to_string())?;

    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn reset_start_window(app: tauri::AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window("start") else {
        return Err("start window is unavailable".into());
    };
    window
        .set_size(tauri::LogicalSize::new(900.0, 600.0))
        .map_err(|error| error.to_string())?;
    window.center().map_err(|error| error.to_string())?;
    window.show().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())?;
    window
        .emit("start-window-reset", ())
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;

    #[test]
    fn progress_overlay_visibility_honors_preference_and_current_task_dismissal() {
        assert!(should_show_progress_overlay(true, true, false));
        assert!(!should_show_progress_overlay(true, false, false));
        assert!(!should_show_progress_overlay(true, true, true));
        assert!(!should_show_progress_overlay(false, true, false));
    }
}
