use isideload::util::storage::SideloadingStorage;
use rootcause::prelude::*;
use std::collections::HashMap;
use std::ffi::{CStr, CString, c_char, c_void};
use std::sync::{LazyLock, Mutex, RwLock};
use zeroize::Zeroizing;

/// C ABI callback table registered by the iOS Swift host to persist secrets in Keychain.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct MbKeychainCallbacks {
    pub ctx: *mut c_void,
    pub set: Option<unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> bool>,
    pub get: Option<unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_char>,
    pub remove: Option<unsafe extern "C" fn(*mut c_void, *const c_char) -> bool>,
    pub free_host_string: Option<unsafe extern "C" fn(*mut c_void, *mut c_char)>,
}

// SAFETY: The Swift host registers thread-safe Keychain callbacks (SecItem* is thread-safe).
unsafe impl Send for MbKeychainCallbacks {}
unsafe impl Sync for MbKeychainCallbacks {}

static REGISTERED_KEYCHAIN: LazyLock<RwLock<Option<MbKeychainCallbacks>>> =
    LazyLock::new(|| RwLock::new(None));

static FALLBACK_MEMORY: LazyLock<Mutex<HashMap<String, Zeroizing<String>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn register_keychain_callbacks(callbacks: MbKeychainCallbacks) {
    let mut guard = REGISTERED_KEYCHAIN
        .write()
        .unwrap_or_else(|e| e.into_inner());
    let has_all = callbacks.set.is_some()
        && callbacks.get.is_some()
        && callbacks.remove.is_some()
        && callbacks.free_host_string.is_some();
    if has_all {
        *guard = Some(callbacks);
    } else {
        *guard = None;
    }
}

/// RAII guard guaranteeing `free_host_string` is invoked even if decoding panics/unwinds.
struct HostStringGuard {
    ptr: *mut c_char,
    ctx: *mut c_void,
    free_fn: Option<unsafe extern "C" fn(*mut c_void, *mut c_char)>,
}

impl Drop for HostStringGuard {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            if let Some(free_fn) = self.free_fn {
                // SAFETY: `self.ptr` was allocated by `get_fn` and is freed exactly once while
                // the caller holds the `REGISTERED_KEYCHAIN` read lock.
                unsafe { free_fn(self.ctx, self.ptr) };
            }
        }
    }
}

/// `SideloadingStorage` implementation backed by iOS Keychain via C callbacks.
/// Falls back to process memory only when no host callbacks are registered (e.g. unit tests).
#[derive(Default)]
pub struct KeychainBridgeStorage;

impl KeychainBridgeStorage {
    pub fn new() -> Self {
        Self
    }
}

impl SideloadingStorage for KeychainBridgeStorage {
    fn store(&self, key: &str, value: &str) -> Result<(), Report> {
        let guard = REGISTERED_KEYCHAIN
            .read()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(cb) = guard.as_ref() {
            if let Some(set_fn) = cb.set {
                let c_key = CString::new(key)
                    .map_err(|_| report!("Keychain storage key contains interior NUL byte"))?;
                if value.as_bytes().contains(&0) {
                    return Err(report!("Keychain storage value contains interior NUL byte"));
                }
                let mut c_val_buf = Zeroizing::new(Vec::with_capacity(value.len() + 1));
                c_val_buf.extend_from_slice(value.as_bytes());
                c_val_buf.push(0);
                // SAFETY: `c_key` and `c_val_buf` are valid NUL-terminated UTF-8 strings for the duration of the call,
                // and `guard` keeps the registered callback table alive and synchronized.
                let ok = unsafe {
                    set_fn(
                        cb.ctx,
                        c_key.as_ptr(),
                        c_val_buf.as_ptr() as *const c_char,
                    )
                };
                if ok {
                    return Ok(());
                }
                return Err(report!("写入 iOS 钥匙串失败"));
            }
        }
        drop(guard);

        let mut mem = FALLBACK_MEMORY.lock().unwrap_or_else(|e| e.into_inner());
        mem.insert(key.to_string(), Zeroizing::new(value.to_string()));
        Ok(())
    }

    fn retrieve(&self, key: &str) -> Result<Option<String>, Report> {
        let guard = REGISTERED_KEYCHAIN
            .read()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(cb) = guard.as_ref() {
            if let Some(get_fn) = cb.get {
                let c_key = CString::new(key)
                    .map_err(|_| report!("Keychain lookup key contains interior NUL byte"))?;
                // SAFETY: `c_key` is a valid NUL-terminated UTF-8 string; returned pointer is owned by `HostStringGuard`.
                let raw_ptr = unsafe { get_fn(cb.ctx, c_key.as_ptr()) };
                if raw_ptr.is_null() {
                    return Ok(None);
                }
                let host_str = HostStringGuard {
                    ptr: raw_ptr,
                    ctx: cb.ctx,
                    free_fn: cb.free_host_string,
                };
                let result = unsafe { CStr::from_ptr(host_str.ptr) }
                    .to_str()
                    .map(|s| s.to_string())
                    .map_err(|_| report!("iOS 钥匙串返回了非 UTF-8 数据"));
                drop(host_str);
                return result.map(Some);
            }
        }
        drop(guard);

        let mem = FALLBACK_MEMORY.lock().unwrap_or_else(|e| e.into_inner());
        Ok(mem.get(key).map(|v| (**v).clone()))
    }

    fn delete(&self, key: &str) -> Result<(), Report> {
        let guard = REGISTERED_KEYCHAIN
            .read()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(cb) = guard.as_ref() {
            if let Some(remove_fn) = cb.remove {
                let c_key = CString::new(key)
                    .map_err(|_| report!("Keychain delete key contains interior NUL byte"))?;
                // SAFETY: `c_key` is a valid NUL-terminated UTF-8 string, and `guard` keeps `cb` synchronized.
                let ok = unsafe { remove_fn(cb.ctx, c_key.as_ptr()) };
                if ok {
                    return Ok(());
                }
                return Err(report!("删除 iOS 钥匙串条目失败"));
            }
        }
        drop(guard);

        let mut mem = FALLBACK_MEMORY.lock().unwrap_or_else(|e| e.into_inner());
        mem.remove(key);
        Ok(())
    }
}
