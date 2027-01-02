mod commands;
mod pairing;
mod release;
mod state;

use state::{AppState, ensure_dir};
use std::sync::Arc;
use tauri::{Emitter, Manager};

pub fn run() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let _ = isideload::init();
    let _ = state::run_anisette_schema_migration_if_needed();

    let initial_minimize_to_tray = state::load_settings().minimize_to_tray;
    let app_state = Arc::new(AppState::with_minimize_to_tray(initial_minimize_to_tray));

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .level_for("isideload", log::LevelFilter::Warn)
                .level_for("reqwest", log::LevelFilter::Warn)
                .max_file_size(2 * 1024 * 1024)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepOne)
                .target(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::Folder {
                        path: ensure_dir("logs"),
                        file_name: Some("mistakebook-setup".into()),
                    },
                ))
                .target(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::Stdout,
                ))
                .build(),
        )
        .manage(app_state)
        .setup(|app| {
            let _window = app.get_webview_window("main").expect("main window");
            #[cfg(target_os = "macos")]
            {
                use window_vibrancy::{
                    NSVisualEffectMaterial, NSVisualEffectState, apply_vibrancy,
                };
                let _ = apply_vibrancy(
                    &_window,
                    NSVisualEffectMaterial::Sidebar,
                    Some(NSVisualEffectState::Active),
                    None,
                );
            }
            #[cfg(target_os = "windows")]
            {
                let _ = window_vibrancy::apply_mica(&_window, None).or_else(|_| {
                    window_vibrancy::apply_acrylic(&_window, Some((245, 247, 252, 220)))
                });
            }
            setup_tray(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app_handle = window.app_handle();
                let minimize_to_tray = app_handle
                    .state::<Arc<AppState>>()
                    .minimize_to_tray
                    .load(std::sync::atomic::Ordering::SeqCst);
                if minimize_to_tray {
                    let _ = window.hide();
                    api.prevent_close();
                } else {
                    cleanup_before_app_exit(app_handle);
                    app_handle.exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::phones,
            commands::pair_phone,
            commands::account,
            commands::sign_in,
            commands::submit_2fa,
            commands::submit_cert_revoke,
            commands::sign_out,
            commands::reset_anisette_cache,
            commands::latest_release,
            commands::check_updates,
            commands::get_settings,
            commands::update_settings,
            commands::records,
            commands::forget_phone,
            commands::install,
            commands::inject_pairing_file,
            commands::export_pairing_file,
            commands::copy_pairing_scheme_url,
        ])
        .build(tauri::generate_context!())
        .expect("MistakeBook Setup failed to build");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            cleanup_before_app_exit(app_handle);
        }
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen {
            has_visible_windows,
            ..
        } = event
        {
            if !has_visible_windows {
                show_main(app_handle);
            }
        }
    });
}

fn cleanup_before_app_exit(app_handle: &tauri::AppHandle) {
    let state = app_handle.state::<Arc<AppState>>();
    state
        .is_exiting
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let _ = app_handle.remove_tray_by_id("main");
    commands::abort_pending_interactive_requests_on_exit(state.inner());
    commands::clear_pending_pairing_clipboard_on_exit(state.inner());
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::tray::TrayIconBuilder;
    let open = MenuItemBuilder::with_id("open", "打开错题本安装助手").build(app)?;
    let devices = MenuItemBuilder::with_id("devices", "查看 7 天续签状态").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "完全退出").build(app)?;
    let menu = MenuBuilder::new(app)
        .item(&open)
        .item(&devices)
        .separator()
        .item(&quit)
        .build()?;
    let mut builder = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .tooltip("错题本安装助手 · MistakeBook Setup")
        .show_menu_on_left_click(true);
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder.icon_as_template(false);
    }
    builder
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            "devices" => {
                let _ = app.emit("open-devices", ());
                show_main(app);
            }
            "quit" => {
                cleanup_before_app_exit(app);
                app.exit(0);
            }
            _ => {}
        })
        .build(app)?;
    Ok(())
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}
