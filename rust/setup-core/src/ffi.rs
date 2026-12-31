use crate::service::{self, ApiError};
use crate::state::{AppSettings, AppState, EventEmitterFn};
use serde::Serialize;
use serde_json::Value;
use std::ffi::{CStr, CString, c_char, c_void};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, OnceLock};
use tokio::runtime::Runtime;

pub type SetupCoreEventCallback = Option<
    unsafe extern "C" fn(ctx: *mut c_void, event_name: *const c_char, payload_json: *const c_char),
>;

struct CoreRuntime {
    runtime: Runtime,
    state: Arc<AppState>,
}

static CORE_RUNTIME: OnceLock<CoreRuntime> = OnceLock::new();

fn core_runtime() -> Result<&'static CoreRuntime, ApiError> {
    if let Some(rt) = CORE_RUNTIME.get() {
        return Ok(rt);
    }
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let _ = isideload::init();
    let runtime =
        Runtime::new().map_err(|e| ApiError::msg(format!("初始化 Tokio 运行时失败：{e}")))?;
    let state = Arc::new(AppState::new());
    let _ = CORE_RUNTIME.set(CoreRuntime { runtime, state });
    Ok(CORE_RUNTIME.get().expect("CORE_RUNTIME initialized"))
}

fn c_str_to_string(ptr: *const c_char) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    // Safety: caller guarantees valid NUL-terminated UTF-8 string pointer.
    unsafe { CStr::from_ptr(ptr) }
        .to_str()
        .ok()
        .map(ToString::to_string)
}

fn into_c_string(s: String) -> *mut c_char {
    CString::new(s)
        .unwrap_or_else(|_| {
            CString::new(r#"{"ok":false,"error":{"kind":"message","message":"encoding error"}}"#)
                .unwrap()
        })
        .into_raw()
}

fn ok_envelope<T: Serialize>(data: &T) -> String {
    serde_json::json!({
        "ok": true,
        "data": data,
    })
    .to_string()
}

fn err_envelope(err: ApiError) -> String {
    serde_json::json!({
        "ok": false,
        "error": err,
    })
    .to_string()
}

fn req_str(args: &Value, key: &str) -> Result<String, ApiError> {
    args.get(key)
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .ok_or_else(|| ApiError::msg(format!("缺少必填参数：{key}")))
}

fn opt_str(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(ToString::to_string)
}

fn opt_u64(args: &Value, key: &str) -> Option<u64> {
    args.get(key).and_then(Value::as_u64)
}

fn opt_u32(args: &Value, key: &str) -> Option<u32> {
    args.get(key)
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
}

fn dispatch_json(method: &str, args_json: &str) -> String {
    let args: Value = if args_json.trim().is_empty() {
        Value::Object(serde_json::Map::new())
    } else {
        match serde_json::from_str(args_json) {
            Ok(v) => v,
            Err(e) => return err_envelope(ApiError::msg(format!("参数 JSON 格式无效：{e}"))),
        }
    };

    let rt = match core_runtime() {
        Ok(r) => r,
        Err(e) => return err_envelope(e),
    };
    let state = rt.state.clone();

    match method {
        "app_info" => ok_envelope(&service::app_info()),
        "phones" => match rt.runtime.block_on(service::list_phones()) {
            Ok(v) => ok_envelope(&v),
            Err(e) => err_envelope(e),
        },
        "pair_phone" => {
            let udid = match req_str(&args, "udid") {
                Ok(u) => u,
                Err(e) => return err_envelope(e),
            };
            match rt.runtime.block_on(service::pair_phone(state, udid)) {
                Ok(()) => ok_envelope(&Value::Null),
                Err(e) => err_envelope(e),
            }
        }
        "account" => ok_envelope(&rt.runtime.block_on(service::account_status(state))),
        "sign_in" => {
            let apple_id = match req_str(&args, "apple_id") {
                Ok(v) => v,
                Err(e) => return err_envelope(e),
            };
            let password = match req_str(&args, "password") {
                Ok(v) => v,
                Err(e) => return err_envelope(e),
            };
            match rt
                .runtime
                .block_on(service::sign_in(state, apple_id, password))
            {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "submit_2fa" => {
            let nonce = match opt_u64(&args, "nonce") {
                Some(n) => n,
                None => return err_envelope(ApiError::msg("缺少必填参数：nonce")),
            };
            let action = opt_str(&args, "action").unwrap_or_else(|| "submit".into());
            let code = opt_str(&args, "code");
            let number_id = opt_u32(&args, "number_id");
            match rt
                .runtime
                .block_on(service::submit_2fa(state, nonce, action, code, number_id))
            {
                Ok(()) => ok_envelope(&Value::Null),
                Err(e) => err_envelope(e),
            }
        }
        "submit_cert_revoke" => {
            let nonce = match opt_u64(&args, "nonce") {
                Some(n) => n,
                None => return err_envelope(ApiError::msg("缺少必填参数：nonce")),
            };
            let serials: Option<Vec<String>> = args
                .get("serials")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            match rt
                .runtime
                .block_on(service::submit_cert_revoke(state, nonce, serials))
            {
                Ok(()) => ok_envelope(&Value::Null),
                Err(e) => err_envelope(e),
            }
        }
        "sign_out" => match rt.runtime.block_on(service::sign_out(state)) {
            Ok(()) => ok_envelope(&Value::Null),
            Err(e) => err_envelope(e),
        },
        "latest_release" => match rt.runtime.block_on(service::latest_release()) {
            Ok(v) => ok_envelope(&v),
            Err(e) => err_envelope(e),
        },
        "release_by_tag" => {
            let tag = match req_str(&args, "tag") {
                Ok(t) => t,
                Err(e) => return err_envelope(e),
            };
            match rt.runtime.block_on(service::release_by_tag(tag)) {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "check_updates" => {
            let channel = opt_str(&args, "channel");
            let timeout_ms = opt_u64(&args, "timeout_ms");
            match rt
                .runtime
                .block_on(service::check_updates(channel, timeout_ms))
            {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "check_desktop_self_update" => {
            let current_version = opt_str(&args, "current_version");
            let channel = opt_str(&args, "channel");
            match rt
                .runtime
                .block_on(service::check_desktop_self_update(current_version, channel))
            {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "download_and_verify_desktop_update" => {
            let url = match req_str(&args, "url") {
                Ok(v) => v,
                Err(e) => return err_envelope(e),
            };
            let expected_sha256 = match req_str(&args, "expected_sha256") {
                Ok(v) => v,
                Err(e) => return err_envelope(e),
            };
            let dest_path = opt_str(&args, "dest_path");
            let mirror = opt_str(&args, "mirror");
            match rt
                .runtime
                .block_on(service::download_and_verify_desktop_update(
                    state,
                    url,
                    expected_sha256,
                    dest_path,
                    mirror,
                )) {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "cancel_desktop_self_update" => {
            service::cancel_desktop_self_update(state);
            ok_envelope(&Value::Null)
        }
        "cleanup_desktop_update_cache" => ok_envelope(&service::cleanup_desktop_update_cache()),
        "get_settings" => ok_envelope(&service::get_settings()),
        "update_settings" => {
            let settings: AppSettings = match args
                .get("settings")
                .cloned()
                .map(serde_json::from_value)
                .unwrap_or_else(|| serde_json::from_value(args.clone()))
            {
                Ok(s) => s,
                Err(e) => return err_envelope(ApiError::msg(format!("设置参数无效：{e}"))),
            };
            match rt.runtime.block_on(service::update_settings(settings)) {
                Ok(()) => ok_envelope(&Value::Null),
                Err(e) => err_envelope(e),
            }
        }
        "records" => ok_envelope(&service::list_records()),
        "forget_phone" => {
            let udid = match req_str(&args, "udid") {
                Ok(u) => u,
                Err(e) => return err_envelope(e),
            };
            match service::forget_phone(udid) {
                Ok(()) => ok_envelope(&Value::Null),
                Err(e) => err_envelope(e),
            }
        }
        "expiry_reminders" => ok_envelope(&service::expiry_reminders()),
        "install" => {
            let udid = opt_str(&args, "udid");
            let local_ipa = opt_str(&args, "local_ipa");
            let source = opt_str(&args, "source");
            let target_tag = opt_str(&args, "target_tag");
            let prefer_wireless = args
                .get("prefer_wireless")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            match rt.runtime.block_on(service::install_app(
                state,
                udid,
                local_ipa,
                source,
                target_tag,
                prefer_wireless,
            )) {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "wireless_renew" => {
            let udid = opt_str(&args, "udid");
            let target_tag = opt_str(&args, "target_tag");
            match rt.runtime.block_on(service::install_app(
                state,
                udid,
                None,
                Some("wireless-renew".into()),
                target_tag,
                true,
            )) {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "inject_pairing_file" => {
            let udid = match req_str(&args, "udid") {
                Ok(u) => u,
                Err(e) => return err_envelope(e),
            };
            match rt
                .runtime
                .block_on(service::inject_pairing_file(state, udid))
            {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "export_pairing_file" => {
            let udid = match req_str(&args, "udid") {
                Ok(u) => u,
                Err(e) => return err_envelope(e),
            };
            let save_path = match req_str(&args, "save_path") {
                Ok(p) => p,
                Err(e) => return err_envelope(e),
            };
            match rt
                .runtime
                .block_on(service::export_pairing_file(state, udid, save_path))
            {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "copy_pairing_scheme_url" => {
            let udid = match req_str(&args, "udid") {
                Ok(u) => u,
                Err(e) => return err_envelope(e),
            };
            match rt
                .runtime
                .block_on(service::copy_pairing_scheme_url(state, udid))
            {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "poll_auto_backup" => {
            let udid = opt_str(&args, "udid");
            match rt.runtime.block_on(service::poll_auto_backup(state, udid)) {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "list_local_backups" => {
            let device_name = opt_str(&args, "device_name");
            ok_envelope(&service::list_local_backups(device_name))
        }
        "push_backup_to_device" => {
            let udid = match req_str(&args, "udid") {
                Ok(u) => u,
                Err(e) => return err_envelope(e),
            };
            let backup_path = match req_str(&args, "backup_path") {
                Ok(p) => p,
                Err(e) => return err_envelope(e),
            };
            match rt
                .runtime
                .block_on(service::push_backup_to_device(state, udid, backup_path))
            {
                Ok(v) => ok_envelope(&v),
                Err(e) => err_envelope(e),
            }
        }
        "check_windows_driver_health" => ok_envelope(&service::check_windows_driver_health()),
        "redact_text" => {
            let input = opt_str(&args, "text").unwrap_or_default();
            ok_envelope(&service::redact_text(&input))
        }
        "humanize_error" => {
            let input = opt_str(&args, "text").unwrap_or_default();
            ok_envelope(&service::humanize_error(&input))
        }
        other => err_envelope(ApiError::msg(format!("未知的 setup-core 方法：{other}"))),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn setup_core_init(callback: SetupCoreEventCallback, ctx: *mut c_void) -> bool {
    let ctx_addr = ctx as usize;
    catch_unwind(AssertUnwindSafe(|| {
        let Ok(rt) = core_runtime() else {
            return false;
        };
        let emitter: Option<EventEmitterFn> = callback.map(|cb| {
            Arc::new(move |event: &str, payload: &str| {
                if let (Ok(ev_c), Ok(pl_c)) = (CString::new(event), CString::new(payload)) {
                    unsafe {
                        cb(ctx_addr as *mut c_void, ev_c.as_ptr(), pl_c.as_ptr());
                    }
                }
            }) as EventEmitterFn
        });
        rt.state.set_event_emitter(emitter);
        true
    }))
    .unwrap_or(false)
}

#[unsafe(no_mangle)]
pub extern "C" fn setup_core_shutdown() {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if let Some(rt) = CORE_RUNTIME.get() {
            rt.state.set_event_emitter(None);
            service::clear_clipboard_on_exit(&rt.state);
        }
    }));
}

/// # Safety
/// `ptr` must either be null or a pointer previously returned by a `setup_core_*` function
/// and must not have been freed already.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn setup_core_free_string(ptr: *mut c_char) {
    if ptr.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
        drop(CString::from_raw(ptr));
    }));
}

#[unsafe(no_mangle)]
pub extern "C" fn setup_core_invoke(
    method: *const c_char,
    args_json: *const c_char,
) -> *mut c_char {
    let result = catch_unwind(AssertUnwindSafe(|| {
        let Some(method_str) = c_str_to_string(method) else {
            return err_envelope(ApiError::msg("method 指针为空或非有效 UTF-8"));
        };
        let args_str = c_str_to_string(args_json).unwrap_or_default();
        dispatch_json(&method_str, &args_str)
    }))
    .unwrap_or_else(|_| err_envelope(ApiError::msg("setup-core 内部发生异常")));
    into_c_string(result)
}

#[unsafe(no_mangle)]
pub extern "C" fn setup_core_app_info() -> *mut c_char {
    let json = catch_unwind(AssertUnwindSafe(|| dispatch_json("app_info", "{}")))
        .unwrap_or_else(|_| err_envelope(ApiError::msg("setup-core 内部发生异常")));
    into_c_string(json)
}

#[unsafe(no_mangle)]
pub extern "C" fn setup_core_list_phones() -> *mut c_char {
    let json = catch_unwind(AssertUnwindSafe(|| dispatch_json("phones", "{}")))
        .unwrap_or_else(|_| err_envelope(ApiError::msg("setup-core 内部发生异常")));
    into_c_string(json)
}

#[unsafe(no_mangle)]
pub extern "C" fn setup_core_check_driver_health() -> *mut c_char {
    let json = catch_unwind(AssertUnwindSafe(|| {
        dispatch_json("check_windows_driver_health", "{}")
    }))
    .unwrap_or_else(|_| err_envelope(ApiError::msg("setup-core 内部发生异常")));
    into_c_string(json)
}

#[unsafe(no_mangle)]
pub extern "C" fn setup_core_list_backups(device_name: *const c_char) -> *mut c_char {
    let json = catch_unwind(AssertUnwindSafe(|| {
        let args = match c_str_to_string(device_name) {
            Some(name) if !name.trim().is_empty() => {
                serde_json::json!({ "device_name": name }).to_string()
            }
            _ => "{}".to_string(),
        };
        dispatch_json("list_local_backups", &args)
    }))
    .unwrap_or_else(|_| err_envelope(ApiError::msg("setup-core 内部发生异常")));
    into_c_string(json)
}

#[unsafe(no_mangle)]
pub extern "C" fn setup_core_get_expiry_reminders() -> *mut c_char {
    let json = catch_unwind(AssertUnwindSafe(|| dispatch_json("expiry_reminders", "{}")))
        .unwrap_or_else(|_| err_envelope(ApiError::msg("setup-core 内部发生异常")));
    into_c_string(json)
}

#[unsafe(no_mangle)]
pub extern "C" fn setup_core_redact_text(input: *const c_char) -> *mut c_char {
    let json = catch_unwind(AssertUnwindSafe(|| {
        let text = c_str_to_string(input).unwrap_or_default();
        let args = serde_json::json!({ "text": text }).to_string();
        dispatch_json("redact_text", &args)
    }))
    .unwrap_or_else(|_| err_envelope(ApiError::msg("setup-core 内部发生异常")));
    into_c_string(json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn take_c_string(ptr: *mut c_char) -> Value {
        assert!(!ptr.is_null());
        let s = unsafe { CStr::from_ptr(ptr) }.to_str().unwrap().to_string();
        unsafe { setup_core_free_string(ptr) };
        serde_json::from_str(&s).unwrap()
    }

    #[test]
    fn c_abi_json_roundtrip_app_info_driver_health_and_redact() {
        assert!(setup_core_init(None, std::ptr::null_mut()));

        let info = take_c_string(setup_core_app_info());
        assert_eq!(info["ok"], true);
        assert_eq!(info["data"]["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(info["data"]["bundle_id"], "com.local.mistakebook");

        let health = take_c_string(setup_core_check_driver_health());
        assert_eq!(health["ok"], true);
        assert!(health["data"]["overall_ok"].is_boolean());

        let backups = take_c_string(setup_core_list_backups(std::ptr::null()));
        assert_eq!(backups["ok"], true);
        assert!(backups["data"].is_array());

        let reminders = take_c_string(setup_core_get_expiry_reminders());
        assert_eq!(reminders["ok"], true);
        assert!(reminders["data"].is_array());

        let secret = CString::new("Cookie: a=1; b=2\nC:/Users/Alice/file.ipa").unwrap();
        let redacted = take_c_string(setup_core_redact_text(secret.as_ptr()));
        assert_eq!(redacted["ok"], true);
        let text = redacted["data"].as_str().unwrap();
        assert!(!text.contains("Alice"));
        assert!(!text.contains("a=1"));

        let method = CString::new("unknown_method").unwrap();
        let args = CString::new("{}").unwrap();
        let err = take_c_string(setup_core_invoke(method.as_ptr(), args.as_ptr()));
        assert_eq!(err["ok"], false);
        assert!(err["error"]["message"].as_str().unwrap().contains("未知"));

        let null_err = take_c_string(setup_core_invoke(std::ptr::null(), std::ptr::null()));
        assert_eq!(null_err["ok"], false);

        // Safe no-op on NULL
        unsafe { setup_core_free_string(std::ptr::null_mut()) };
        setup_core_shutdown();
    }
}
