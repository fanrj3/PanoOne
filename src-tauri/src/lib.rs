#![cfg_attr(not(feature = "desktop"), allow(dead_code, unused_imports))]
#![allow(unexpected_cfgs)]

mod app_state;
pub mod cli_config;
mod commands;
pub mod controller_discovery;
pub mod core;
pub mod diagnostics;
pub mod observability;
pub mod metadata;
pub mod mcp_launcher;
pub mod network;
pub mod lan_pairing;
pub mod node_p4_pairing;
pub mod node_p4_tls;
mod runtime;
pub mod service;
pub mod kernel_api;
pub mod terminal_launcher;
pub use runtime::maintenance::run_maintenance;

#[cfg(feature = "desktop")]
mod credentials;
#[cfg(feature = "desktop")]
mod device_identity;
#[cfg(all(feature = "desktop", target_os = "windows"))]
mod window_animation;
#[cfg(all(feature = "desktop", target_os = "windows"))]
mod start_window_shape;
#[cfg(not(feature = "desktop"))]
pub mod web_launcher;

#[cfg(feature = "desktop")]
use tauri::Manager;
#[cfg(feature = "desktop")]
use anyhow::Context;

#[cfg(feature = "desktop")]
use app_state::{AppState, MetadataState};
#[cfg(feature = "desktop")]
use commands::window::position_progress_window;

#[cfg(feature = "desktop")]
pub fn run() {
    // The managed debug launcher can be started from a separate desktop
    // session without inheriting the shell's QA environment. Keep debug
    // builds usable in that case; release builds retain the strict checks.
    if cfg!(debug_assertions) {
        std::env::set_var("PANOON_DEV_SKIP_DIAGNOSTIC_ACL", "1");
        std::env::set_var("PANOON_DEV_SKIP_WINDOW_SHAPE", "1");
        let debug_root = std::env::temp_dir().join(format!("PanoOne-debug-{}", std::process::id()));
        if std::env::var_os("PANOON_DIAGNOSTICS_DIR").is_none() {
            std::env::set_var("PANOON_DIAGNOSTICS_DIR", debug_root.join("diagnostics"));
        }
        if std::env::var_os("PANOON_RUNTIME_STATE_DIR").is_none() {
            std::env::set_var("PANOON_RUNTIME_STATE_DIR", debug_root.join("runtime"));
        }
        if std::env::var_os("PANOON_AREA_JOB_STATE_FILE").is_none() {
            std::env::set_var("PANOON_AREA_JOB_STATE_FILE", debug_root.join("state").join("area-jobs.json"));
        }
        if std::env::var_os("PANOON_DISTRIBUTED_STATE_FILE").is_none() {
            std::env::set_var("PANOON_DISTRIBUTED_STATE_FILE", debug_root.join("state").join("distributed-jobs.json"));
        }
        if std::env::var_os("PANOON_WEBVIEW_DATA_DIR").is_none() {
            std::env::set_var("PANOON_WEBVIEW_DATA_DIR", debug_root.join("webview"));
            std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", debug_root.join("webview"));
        }
    }
    observability::initialize("desktop").expect("无法初始化运行日志");
    if runtime::process_lifecycle::maintenance_active() { eprintln!("应用安装目录正在维护"); return; }
    let mut context = tauri::generate_context!();
    // Native QA can keep WebView state inside its workspace. Tauri creates the
    // default directory before WebView2 reads WEBVIEW2_USER_DATA_FOLDER.
    let preview_webview_dir = if cfg!(debug_assertions) {
        std::env::var_os("PANOON_WEBVIEW_DATA_DIR").map(std::path::PathBuf::from)
    } else {
        None
    };
    if let Some(directory) = &preview_webview_dir {
        assert!(directory.is_absolute(), "PANOON_WEBVIEW_DATA_DIR must be absolute");
        for window in &mut context.config_mut().app.windows {
            window.create = false;
        }
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState::default())
        .manage(MetadataState::default())
        .invoke_handler({
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
            credentials::get_mapillary_credential_status,
            credentials::save_mapillary_token,
            commands::user_settings::read_user_settings,
            commands::user_settings::write_user_settings,
            commands::user_settings::open_user_settings,
            commands::metadata::metadata_request,
            commands::metadata::metadata_progress,
            commands::metadata::cancel_metadata,
            commands::metadata::stage_project_workspace,
            commands::metadata::take_project_workspace,
            commands::desktop_flow::desktop_flow_connect,
            commands::desktop_flow::desktop_flow_reply,
            commands::desktop_flow::desktop_flow_disconnect,
            commands::download::parse_panoids,
            commands::workspace::ensure_workspace,
            commands::workspace::default_workspace_root,
            commands::download::preflight_download,
            commands::download::inspect_download_config,
            commands::download::verify_download_index,
            commands::download::start_download,
            commands::download::resume_download,
            commands::download::retry_failed,
            commands::download::get_job_snapshot,
            commands::download::cancel_job,
            commands::download::set_download_paused,
            commands::window::sync_download_progress,
            commands::window::dismiss_progress_overlay,
            commands::window::show_main_window,
            commands::window::get_launch_selection,
            commands::window::reveal_start_window,
            commands::window::configure_start_window,
            commands::window::reset_start_window,
            runtime::shutdown::get_app_close_state,
            runtime::shutdown::confirm_app_close,
            runtime::shutdown::cancel_app_close,
            commands::app::get_app_version,
            commands::app::github_has_no_stable_release,
            commands::app::fetch_plugin_catalog,
            commands::mcp::get_mcp_integration_status,
            commands::agent::agent_request,
            commands::agent_attachments::agent_import_attachment,
            commands::service::check_service_status,
            commands::service::ensure_local_service,
            commands::service::stop_local_service,
            commands::service::begin_runtime_maintenance,
            commands::service::runtime_maintenance_status,
            commands::service::end_runtime_maintenance,
            commands::files::open_external_url,
            commands::worker::get_distributed_jobs,
            commands::worker::cancel_distributed_job,
            commands::worker::get_distributed_workers,
            commands::worker::get_distributed_job,
            commands::worker::create_session_distributed_download,
            commands::worker::resolve_network_proxy,
            commands::worker::check_network_connections,
            commands::worker::cancel_session_distributed_download,
            commands::worker::set_distributed_worker_paused,
            commands::worker::set_distributed_job_paused,
            commands::service::get_node_runtime_status,
            commands::kernel::kernel_request,
            commands::service::set_local_controller_sharing,
            commands::service::get_local_controller_pairing,
            commands::service::start_controller_node,
            commands::service::stop_controller_node,
            commands::service::measure_controller_channel,
            commands::worker::pair_lan_controller,
            commands::worker::start_worker_node,
            commands::worker::stop_worker_node,
            commands::worker::validate_worker_storage_path,
            commands::area::plan_gsv_collection,
            commands::area::start_area_metadata_job,
            commands::area::list_area_metadata_jobs,
            commands::area::get_area_metadata_job,
            commands::area::update_area_metadata_job,
            commands::area::move_area_metadata_job,
            commands::area::resume_area_metadata_job,
            commands::area::cancel_area_metadata_job,
            commands::area::load_area_metadata_result,
            commands::area::save_area_metadata_result,
            commands::area::download_area_metadata,
            commands::diagnostics::export_diagnostics_bundle,
            commands::diagnostics::open_diagnostics_folder,
            commands::diagnostics::append_frontend_log_events,
            commands::diagnostics::get_logging_status,
            commands::diagnostics::list_diagnostics_reports,
            commands::diagnostics::get_diagnostics_report,
            commands::diagnostics::save_diagnostics_report,
            commands::diagnostics::update_logging_settings,
            commands::diagnostics::clear_diagnostics_history,
            commands::files::open_path,
            commands::files::read_text_file,
            commands::files::list_project_directory,
            commands::files::list_project_directory_page,
            commands::files::get_image_projection,
            commands::files::write_text_file,
            commands::files::verify_output,
            commands::dataset::browse_dataset_manifest,
            commands::export::export_dataset_selection,
            commands::export::export_area_selection,
            commands::area_retry::export_area_retry_candidates,
            commands::files::read_preview_image
            ];
            move |invoke: tauri::ipc::Invoke<tauri::Wry>| {
                let context = match invoke.message.payload() {
                    tauri::ipc::InvokeBody::Json(body) => body.get("diagnosticsContext").cloned().unwrap_or_else(|| serde_json::json!({})),
                    _ => serde_json::json!({}),
                };
                let _guard = match observability::context::enter(context) {
                    Ok(guard) => guard,
                    Err(error) => { invoke.resolver.reject(error.to_string()); return true; }
                };
                handler(invoke)
            }
        })
        .setup(move |app| {
            if let Some(directory) = &preview_webview_dir {
                for config in &app.config().app.windows {
                    tauri::WebviewWindowBuilder::from_config(app, config)?
                        .data_directory(directory.clone())
                        .build()
                        .with_context(|| format!("startup: create {} window", config.label))?;
                }
            }
            let logger = observability::global().context("startup: access diagnostics logger")?;
            let app_data = app.path().app_data_dir().context("startup: resolve app data directory")?;
            observability::export::register_legacy_reports(&logger.root, &app_data.join("diagnostics"))
                .context("startup: register legacy diagnostics")?;
            let window = app.get_webview_window("main").expect("main window");
            window.set_title("PanoOne").context("startup: set main window title")?;
            // The Start window is the entry point. Keep the workbench hidden until
            // the user chooses a project (new, open, or recent).
            let show_debug_workbench = cfg!(debug_assertions)
                && std::env::var("PANOON_DEV_SHOW_MAIN").as_deref() == Ok("1");
            if show_debug_workbench {
                window.show().context("startup: show debug main window")?;
                window.set_focus().context("startup: focus debug main window")?;
            } else {
                window.hide().context("startup: hide main window")?;
            }
            if let Some(start) = app.get_webview_window("start") {
                // WebView2 may not expose the native HWND until the event loop
                // has processed the initial window creation. Defer all native
                // setup and retry briefly so startup never fails just because
                // the transparent entry window is still bootstrapping.
                let app_handle = app.handle().clone();
                let retry_start = start.clone();
                tauri::async_runtime::spawn(async move {
                    for _ in 0..20 {
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                        #[cfg(target_os = "windows")]
                        if retry_start.hwnd().is_err() {
                            continue;
                        }
                        if let Ok(size) = retry_start.inner_size() {
                            if size.width < 64 || size.height < 64 {
                                let _ = retry_start.set_size(tauri::LogicalSize::new(900.0, 600.0));
                                let _ = retry_start.center();
                            }
                        }
                        if let Err(error) = commands::window::apply_start_window_shape(&app_handle, None, None) {
                            if cfg!(debug_assertions) {
                                eprintln!("deferred start window setup failed: {error}");
                            }
                            continue;
                        }
                        let _ = retry_start.set_title("PanoOne");
                        #[cfg(target_os = "windows")]
                        if let Ok(hwnd) = retry_start.hwnd() {
                            let _ = start_window_shape::update(hwnd);
                        }
                        break;
                    }
                    // The page shows the window once it has mounted
                    // (configure_start_window). Show it anyway if the page
                    // never reports, so a failed load still reaches the user.
                    let fallback = if cfg!(debug_assertions) { 60 } else { 8 };
                    tokio::time::sleep(std::time::Duration::from_secs(fallback)).await;
                    if !commands::window::start_window_page_ready() {
                        let _ = retry_start.show();
                        let _ = retry_start.set_focus();
                    }
                });
            }
            #[cfg(target_os = "macos")]
            window.set_decorations(true)?;
            let mut progress_builder = tauri::WebviewWindowBuilder::new(
                app,
                "progress",
                tauri::WebviewUrl::App("index.html?window=progress".into()),
            )
            .title("PanoOn Progress")
            .inner_size(304.0, 94.0)
            .resizable(false)
            .decorations(false)
            .always_on_top(true)
            .visible_on_all_workspaces(true)
            .skip_taskbar(true)
            .focused(false)
            .shadow(true)
            .visible(false);
            if let Some(directory) = &preview_webview_dir {
                progress_builder = progress_builder.data_directory(directory.clone());
            }
            let progress = progress_builder.build().context("startup: create progress window")?;
            if let Err(error) = position_progress_window(&progress) {
                let skip_position = cfg!(debug_assertions)
                    && std::env::var("PANOON_DEV_SKIP_WINDOW_SHAPE").as_deref() == Ok("1");
                if !skip_position {
                    return Err(anyhow::Error::msg(error).context("startup: position progress window").into());
                }
                eprintln!("development progress window positioning skipped: {error}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(target_os = "windows")]
            if window.label() == "start" && matches!(event, tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. }) {
                if let Ok(hwnd) = window.hwnd() {
                    let _ = start_window_shape::update(hwnd);
                }
            }
            if matches!(window.label(), "main" | "start") {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    if !runtime::shutdown::is_complete() {
                        api.prevent_close();
                        runtime::shutdown::request_close(window.app_handle(), Some(window.label()), 0);
                    }
                }
            }
            if window.label() == "start" && matches!(event, tauri::WindowEvent::Destroyed) {
                let app = window.app_handle();
                let main_visible = app
                    .get_webview_window("main")
                    .and_then(|main| main.is_visible().ok())
                    .unwrap_or(false);
                if !main_visible {
                    app.exit(0);
                }
            }
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.app_handle().exit(0);
            }
        })
        .build(context)
        .expect("创建 PanoOn 应用失败")
        .run(move |app, event| {
            // Diagnostics are already drained by confirmed close. No joins,
            // filesystem flushes or incident archives run on the UI Exit event.
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if !runtime::shutdown::is_complete() {
                    api.prevent_exit();
                    runtime::shutdown::request_close(app, None, code.unwrap_or(0));
                }
            }
        });
}
