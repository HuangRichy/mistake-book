use crate::auth::{self, TwoFactorPromptEvent};
use crate::ipa;
use crate::loopback;
use crate::signer;
use crate::storage::{MbKeychainCallbacks, register_keychain_callbacks};
use serde::Serialize;
use std::ffi::{CString, c_char, c_void};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

const MAX_FFI_CSTR_BYTES: usize = 64 * 1024;

pub type MbProgressCallback =
    Option<unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char, u32)>;
pub type MbTwoFactorCallback = Option<unsafe extern "C" fn(*mut c_void, *const c_char)>;

#[derive(Serialize)]
struct FfiErrorBody {
    code: &'static str,
    message: String,
}

#[derive(Serialize)]
struct FfiEnvelope<T: Serialize> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<FfiErrorBody>,
}

fn into_c_json<T: Serialize>(result: Result<T, (&'static str, String)>) -> *mut c_char {
    let payload = match result {
        Ok(data) => FfiEnvelope {
            ok: true,
            data: Some(data),
            error: None,
        },
        Err((code, message)) => FfiEnvelope {
            ok: false,
            data: None,
            error: Some(FfiErrorBody { code, message }),
        },
    };
    let serialized = serde_json::to_string(&payload).unwrap_or_else(|_| {
        r#"{"ok":false,"error":{"code":"serialize_error","message":"内部序列化失败"}}"#.to_string()
    });
    match CString::new(serialized) {
        Ok(cs) => cs.into_raw(),
        Err(_) => CString::new(
            r#"{"ok":false,"error":{"code":"nul_error","message":"结果包含非法字符"}}"#,
        )
        .map(CString::into_raw)
        .unwrap_or(std::ptr::null_mut()),
    }
}

fn ffi_guard<F>(f: F) -> *mut c_char
where
    F: FnOnce() -> *mut c_char,
{
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(ptr) => ptr,
        Err(_) => into_c_json::<serde_json::Value>(Err((
            "internal_panic",
            "签名核心内部发生异常，请重试。".to_string(),
        ))),
    }
}

unsafe fn opt_c_str(ptr: *const c_char) -> Result<Option<String>, (&'static str, String)> {
    if ptr.is_null() {
        return Ok(None);
    }
    let mut len = 0usize;
    while len <= MAX_FFI_CSTR_BYTES {
        if unsafe { *ptr.add(len) } == 0 {
            break;
        }
        len += 1;
    }
    if len > MAX_FFI_CSTR_BYTES {
        return Err((
            "invalid_arg",
            format!("传入参数长度超过安全上限（{MAX_FFI_CSTR_BYTES} 字节）"),
        ));
    }
    let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, len) };
    let s = std::str::from_utf8(bytes)
        .map_err(|_| ("invalid_utf8", "传入参数包含无效 UTF-8 字符串".to_string()))?;
    Ok(Some(s.to_string()))
}

unsafe fn req_c_str(ptr: *const c_char, field: &str) -> Result<String, (&'static str, String)> {
    match unsafe { opt_c_str(ptr) }? {
        Some(s) if !s.trim().is_empty() => Ok(s),
        _ => Err(("invalid_arg", format!("缺少必要参数：{field}"))),
    }
}

struct SendPtr(*mut c_void);
// SAFETY: Host context pointers passed to C callbacks are thread-safe or managed by the host runtime,
// and invocations hold the `CallbackLifetimeGuard` mutex across the entire C callback execution
// so `Drop` cannot return while a callback is still dereferencing `ctx`.
unsafe impl Send for SendPtr {}
unsafe impl Sync for SendPtr {}

impl SendPtr {
    fn as_ptr(&self) -> *mut c_void {
        self.0
    }
}

/// Ensures host callback context pointers are never dereferenced after the synchronous FFI call returns.
/// Callback threads acquire the mutex for the entire duration of the C call; `Drop` acquires the mutex
/// to flip the flag to `false`, guaranteeing mutual exclusion against in-flight callbacks.
struct CallbackLifetimeGuard(Arc<Mutex<bool>>);

impl CallbackLifetimeGuard {
    fn new() -> (Self, Arc<Mutex<bool>>) {
        let alive = Arc::new(Mutex::new(true));
        (Self(alive.clone()), alive)
    }
}

impl Drop for CallbackLifetimeGuard {
    fn drop(&mut self) {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        *guard = false;
    }
}

fn make_progress_closure(
    cb: MbProgressCallback,
    ctx: *mut c_void,
    alive: Arc<Mutex<bool>>,
) -> impl Fn(&str, &str, u32) + Send + Sync + 'static {
    let ctx_wrap = SendPtr(ctx);
    move |stage: &str, message: &str, percent: u32| {
        if let Some(f) = cb {
            let Ok(c_stage) = CString::new(stage).or_else(|_| CString::new("progress")) else {
                return;
            };
            let Ok(c_msg) = CString::new(message).or_else(|_| CString::new("")) else {
                return;
            };
            let alive_guard = alive.lock().unwrap_or_else(|e| e.into_inner());
            if !*alive_guard {
                return;
            }
            // SAFETY: `c_stage` and `c_msg` remain alive for the duration of the synchronous callback,
            // and holding `alive_guard` guarantees `CallbackLifetimeGuard::drop` cannot complete until `f` returns.
            unsafe {
                f(ctx_wrap.as_ptr(), c_stage.as_ptr(), c_msg.as_ptr(), percent);
            }
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn mb_signer_init(callbacks: MbKeychainCallbacks) {
    let _ = catch_unwind(AssertUnwindSafe(move || {
        crate::ensure_runtime_initialized();
        register_keychain_callbacks(callbacks);
        let _ = auth::ensure_anisette_cache_schema_migrated();
    }));
}

/// # Safety
///
/// `ptr` must be either null or a pointer previously returned by this library via `CString::into_raw`,
/// and must not be freed more than once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mb_signer_free_string(ptr: *mut c_char) {
    let _ = catch_unwind(AssertUnwindSafe(move || {
        if !ptr.is_null() {
            // SAFETY: `ptr` was created via `CString::into_raw` by this library.
            let _ = unsafe { CString::from_raw(ptr) };
        }
    }));
}

/// # Safety
///
/// `pairing_path` must be a valid NUL-terminated UTF-8 C string pointer. `loopback_ip`, if non-null,
/// must be a valid NUL-terminated UTF-8 C string pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mb_signer_check_loopback_and_pairing(
    pairing_path: *const c_char,
    loopback_ip: *const c_char,
) -> *mut c_char {
    ffi_guard(move || {
        crate::ensure_runtime_initialized();
        let pairing = match unsafe { req_c_str(pairing_path, "pairing_path") } {
            Ok(p) => PathBuf::from(p),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let ip_opt = match unsafe { opt_c_str(loopback_ip) } {
            Ok(v) => v,
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };

        match crate::run_async(async move {
            loopback::check_loopback_and_pairing(&pairing, ip_opt.as_deref()).await
        }) {
            Ok(result) => into_c_json(Ok(result)),
            Err(m) => into_c_json::<serde_json::Value>(Err(("runtime_error", m))),
        }
    })
}

/// # Safety
///
/// `apple_id` and `password` must be valid NUL-terminated UTF-8 C string pointers. `anisette_url`,
/// if non-null, must be a valid NUL-terminated UTF-8 C string pointer. `twofa_ctx`, if used by
/// `twofa_cb`, must remain valid for the duration of this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mb_signer_apple_sign_in(
    apple_id: *const c_char,
    password: *const c_char,
    anisette_url: *const c_char,
    twofa_cb: MbTwoFactorCallback,
    twofa_ctx: *mut c_void,
) -> *mut c_char {
    ffi_guard(move || {
        crate::ensure_runtime_initialized();
        let email = match unsafe { req_c_str(apple_id, "apple_id") } {
            Ok(v) => v,
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let pass_raw = match unsafe { req_c_str(password, "password") } {
            Ok(v) => Zeroizing::new(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let ani_opt = match unsafe { opt_c_str(anisette_url) } {
            Ok(v) => v,
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };

        let Some(twofa_fn) = twofa_cb else {
            return into_c_json::<serde_json::Value>(Err((
                "invalid_arg",
                "缺少必要参数：twofa_cb（双重认证回调函数不可为空）".to_string(),
            )));
        };

        let (_cb_guard, alive) = CallbackLifetimeGuard::new();
        let ctx_wrap = SendPtr(twofa_ctx);
        let on_twofa = move |event: TwoFactorPromptEvent| {
            if let Ok(json) = serde_json::to_string(&event)
                && let Ok(c_json) = CString::new(json)
            {
                let alive_guard = alive.lock().unwrap_or_else(|e| e.into_inner());
                if !*alive_guard {
                    return;
                }
                // SAFETY: `c_json` is valid for the duration of the callback, and holding `alive_guard`
                // guarantees `CallbackLifetimeGuard::drop` cannot complete while `twofa_fn` is executing.
                unsafe {
                    twofa_fn(ctx_wrap.as_ptr(), c_json.as_ptr());
                }
            }
        };

        match crate::run_async(async move {
            auth::apple_sign_in(email, pass_raw, ani_opt, on_twofa).await
        }) {
            Ok(res) => into_c_json(res.map_err(|m| ("auth_failed", m))),
            Err(m) => into_c_json::<serde_json::Value>(Err(("runtime_error", m))),
        }
    })
}

/// # Safety
///
/// `action` must be a valid NUL-terminated UTF-8 C string pointer. `code`, if non-null, must be
/// a valid NUL-terminated UTF-8 C string pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mb_signer_submit_2fa(
    nonce: u64,
    action: *const c_char,
    code: *const c_char,
    number_id: u32,
) -> *mut c_char {
    ffi_guard(move || {
        crate::ensure_runtime_initialized();
        let action_str = match unsafe { req_c_str(action, "action") } {
            Ok(v) => v,
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let code_opt = match unsafe { opt_c_str(code) } {
            Ok(v) => v,
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let num_opt = if number_id == 0 {
            None
        } else {
            Some(number_id)
        };

        match crate::run_async(async move {
            auth::submit_2fa(nonce, &action_str, code_opt, num_opt).await
        }) {
            Ok(res) => into_c_json(
                res.map(|()| serde_json::json!({ "submitted": true }))
                    .map_err(|m| ("twofa_failed", m)),
            ),
            Err(m) => into_c_json::<serde_json::Value>(Err(("runtime_error", m))),
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mb_signer_sign_out() -> *mut c_char {
    ffi_guard(|| {
        crate::ensure_runtime_initialized();
        match crate::run_async(async move { auth::sign_out().await }) {
            Ok(res) => into_c_json(
                res.map(|()| serde_json::json!({ "signedOut": true }))
                    .map_err(|m| ("signout_failed", m)),
            ),
            Err(m) => into_c_json::<serde_json::Value>(Err(("runtime_error", m))),
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mb_signer_reset_anisette_cache() -> *mut c_char {
    ffi_guard(|| {
        crate::ensure_runtime_initialized();
        let _guard = match auth::OpGuard::try_acquire(auth::ActiveAuthOp::Clearing) {
            Ok(g) => g,
            Err(msg) => return into_c_json::<serde_json::Value>(Err(("busy", msg))),
        };
        into_c_json(
            auth::reset_anisette_cache()
                .map(|removed| serde_json::json!({ "cleared": true, "removedCount": removed }))
                .map_err(|m| ("reset_anisette_failed", m)),
        )
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mb_signer_get_account_status() -> *mut c_char {
    ffi_guard(|| {
        crate::ensure_runtime_initialized();
        match crate::run_async(async move { auth::get_account_status().await }) {
            Ok(status) => into_c_json(Ok(status)),
            Err(m) => into_c_json::<serde_json::Value>(Err(("runtime_error", m))),
        }
    })
}

/// # Safety
///
/// Required string pointers (`ipa_path`, `cache_dir`, `pairing_path`) must be valid NUL-terminated
/// UTF-8 C strings. Optional string pointers (`expected_sha256`, `target_version`, `loopback_ip`),
/// if non-null, must be valid NUL-terminated UTF-8 C strings. `progress_ctx`, if used by
/// `progress_cb`, must remain valid for the duration of this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mb_signer_prepare_signed_ipa(
    ipa_path: *const c_char,
    expected_sha256: *const c_char,
    target_version: *const c_char,
    remove_extensions: bool,
    cache_dir: *const c_char,
    pairing_path: *const c_char,
    loopback_ip: *const c_char,
    progress_cb: MbProgressCallback,
    progress_ctx: *mut c_void,
) -> *mut c_char {
    ffi_guard(move || {
        crate::ensure_runtime_initialized();
        let ipa = match unsafe { req_c_str(ipa_path, "ipa_path") } {
            Ok(v) => PathBuf::from(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let sha_opt = match unsafe { opt_c_str(expected_sha256) } {
            Ok(v) => v,
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let version = match unsafe { opt_c_str(target_version) } {
            Ok(Some(v)) if !v.trim().is_empty() => v,
            Ok(_) => "unknown".to_string(),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let cache = match unsafe { req_c_str(cache_dir, "cache_dir") } {
            Ok(v) => PathBuf::from(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let pairing = match unsafe { req_c_str(pairing_path, "pairing_path") } {
            Ok(v) => PathBuf::from(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let ip_opt = match unsafe { opt_c_str(loopback_ip) } {
            Ok(v) => v,
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };

        let (_cb_guard, alive) = CallbackLifetimeGuard::new();
        let progress = make_progress_closure(progress_cb, progress_ctx, alive);
        match crate::run_async(async move {
            signer::prepare_signed_ipa(
                &ipa,
                sha_opt.as_deref(),
                &version,
                remove_extensions,
                &cache,
                &pairing,
                ip_opt.as_deref(),
                progress,
            )
            .await
        }) {
            Ok(res) => into_c_json(res.map_err(|m| ("prepare_failed", m))),
            Err(m) => into_c_json::<serde_json::Value>(Err(("runtime_error", m))),
        }
    })
}

/// # Safety
///
/// `cache_dir` must be a valid NUL-terminated UTF-8 C string pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mb_signer_get_prepared_info(cache_dir: *const c_char) -> *mut c_char {
    ffi_guard(move || {
        crate::ensure_runtime_initialized();
        let cache = match unsafe { req_c_str(cache_dir, "cache_dir") } {
            Ok(v) => PathBuf::from(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        match signer::get_prepared_info(&cache) {
            Ok(info) => into_c_json(Ok(info)),
            Err(m) => into_c_json::<serde_json::Value>(Err(("prepared_info_failed", m))),
        }
    })
}

/// # Safety
///
/// `cache_dir` must be a valid NUL-terminated UTF-8 C string pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mb_signer_clear_prepared(cache_dir: *const c_char) -> *mut c_char {
    ffi_guard(move || {
        crate::ensure_runtime_initialized();
        let cache = match unsafe { req_c_str(cache_dir, "cache_dir") } {
            Ok(v) => PathBuf::from(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        match signer::clear_prepared(&cache) {
            Ok(()) => into_c_json(Ok(serde_json::json!({ "cleared": true }))),
            Err(m) => into_c_json::<serde_json::Value>(Err(("clear_failed", m))),
        }
    })
}

/// # Safety
///
/// `cache_dir` and `pairing_path` must be valid NUL-terminated UTF-8 C string pointers.
/// `loopback_ip`, if non-null, must be a valid NUL-terminated UTF-8 C string pointer.
/// `progress_ctx`, if used by `progress_cb`, must remain valid for the duration of this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mb_signer_install_prepared_ipa(
    cache_dir: *const c_char,
    pairing_path: *const c_char,
    loopback_ip: *const c_char,
    progress_cb: MbProgressCallback,
    progress_ctx: *mut c_void,
) -> *mut c_char {
    ffi_guard(move || {
        crate::ensure_runtime_initialized();
        let cache = match unsafe { req_c_str(cache_dir, "cache_dir") } {
            Ok(v) => PathBuf::from(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let pairing = match unsafe { req_c_str(pairing_path, "pairing_path") } {
            Ok(v) => PathBuf::from(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let ip_opt = match unsafe { opt_c_str(loopback_ip) } {
            Ok(v) => v,
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };

        let (_cb_guard, alive) = CallbackLifetimeGuard::new();
        let progress = make_progress_closure(progress_cb, progress_ctx, alive);
        match crate::run_async(async move {
            signer::install_prepared_ipa(&cache, &pairing, ip_opt.as_deref(), progress).await
        }) {
            Ok(res) => into_c_json(res.map_err(|m| ("install_failed", m))),
            Err(m) => into_c_json::<serde_json::Value>(Err(("runtime_error", m))),
        }
    })
}

/// # Safety
///
/// `ipa_path` must be a valid NUL-terminated UTF-8 C string pointer. `current_bundle_id`, if
/// non-null, must be a valid NUL-terminated UTF-8 C string pointer.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mb_signer_inspect_ipa(
    ipa_path: *const c_char,
    current_bundle_id: *const c_char,
) -> *mut c_char {
    ffi_guard(move || {
        crate::ensure_runtime_initialized();
        let ipa_file = match unsafe { req_c_str(ipa_path, "ipa_path") } {
            Ok(v) => PathBuf::from(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let current_bid = match unsafe { opt_c_str(current_bundle_id) } {
            Ok(v) => v,
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };

        match ipa::inspect_ipa(&ipa_file, current_bid.as_deref()) {
            Ok(info) => into_c_json(Ok(info)),
            Err(m) => into_c_json::<serde_json::Value>(Err(("inspect_failed", m))),
        }
    })
}

/// # Safety
///
/// Required string pointers (`ipa_path`, `cache_dir`, `pairing_path`) must be valid NUL-terminated
/// UTF-8 C strings. Optional string pointers (`current_bundle_id`, `loopback_ip`), if non-null,
/// must be valid NUL-terminated UTF-8 C strings. `progress_ctx`, if used by `progress_cb`, must
/// remain valid for the duration of this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mb_signer_sign_and_install_local_ipa(
    ipa_path: *const c_char,
    current_bundle_id: *const c_char,
    remove_extensions: bool,
    cache_dir: *const c_char,
    pairing_path: *const c_char,
    loopback_ip: *const c_char,
    progress_cb: MbProgressCallback,
    progress_ctx: *mut c_void,
) -> *mut c_char {
    ffi_guard(move || {
        crate::ensure_runtime_initialized();
        let ipa_file = match unsafe { req_c_str(ipa_path, "ipa_path") } {
            Ok(v) => PathBuf::from(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let current_bid = match unsafe { opt_c_str(current_bundle_id) } {
            Ok(v) => v,
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let cache = match unsafe { req_c_str(cache_dir, "cache_dir") } {
            Ok(v) => PathBuf::from(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let pairing = match unsafe { req_c_str(pairing_path, "pairing_path") } {
            Ok(v) => PathBuf::from(v),
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };
        let ip_opt = match unsafe { opt_c_str(loopback_ip) } {
            Ok(v) => v,
            Err(e) => return into_c_json::<serde_json::Value>(Err(e)),
        };

        let (_cb_guard, alive) = CallbackLifetimeGuard::new();
        let progress = make_progress_closure(progress_cb, progress_ctx, alive);
        match crate::run_async(async move {
            signer::sign_and_install_local_ipa(
                &ipa_file,
                current_bid.as_deref(),
                remove_extensions,
                &cache,
                &pairing,
                ip_opt.as_deref(),
                progress,
            )
            .await
        }) {
            Ok(res) => into_c_json(res.map_err(|m| ("local_install_failed", m))),
            Err(m) => into_c_json::<serde_json::Value>(Err(("runtime_error", m))),
        }
    })
}
