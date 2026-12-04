pub mod auth;
pub mod ffi;
pub mod loopback;
pub mod signer;
pub mod storage;

use std::future::Future;
use std::sync::{LazyLock, Once};
use tokio::runtime::{Builder, Runtime};

static INIT_ONCE: Once = Once::new();

static GLOBAL_RUNTIME: LazyLock<Runtime> = LazyLock::new(|| {
    Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("mb-ios-signer")
        .enable_all()
        .build()
        .expect("Failed to initialize MistakeBookSigner Tokio runtime")
});

pub fn ensure_runtime_initialized() {
    INIT_ONCE.call_once(|| {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let _ = isideload::init();
    });
}

/// Runs an async future on the shared multi-threaded Tokio runtime and blocks the calling FFI thread.
pub fn run_async<F, R>(fut: F) -> R
where
    F: Future<Output = R> + Send + 'static,
    R: Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    GLOBAL_RUNTIME.handle().spawn(async move {
        let res = fut.await;
        let _ = tx.send(res);
    });
    rx.recv().expect("MistakeBookSigner runtime task panicked")
}

#[cfg(test)]
mod tests {
    use crate::loopback::{DEFAULT_LOOPBACK_IP, parse_loopback_ip};
    use crate::storage::KeychainBridgeStorage;
    use isideload::util::storage::SideloadingStorage;
    use std::net::{IpAddr, Ipv4Addr};

    #[test]
    fn parses_default_and_custom_loopback_ip() {
        assert_eq!(
            parse_loopback_ip(None).unwrap(),
            IpAddr::V4(Ipv4Addr::new(10, 7, 0, 1))
        );
        assert_eq!(
            parse_loopback_ip(Some("")).unwrap(),
            DEFAULT_LOOPBACK_IP.parse::<IpAddr>().unwrap()
        );
        assert!(parse_loopback_ip(Some("not-an-ip")).is_err());
    }

    #[test]
    fn keychain_bridge_fallback_roundtrips() {
        let storage = KeychainBridgeStorage::new();
        storage.store("test_key_1", "secret_val").unwrap();
        assert_eq!(
            storage.retrieve("test_key_1").unwrap().as_deref(),
            Some("secret_val")
        );
        storage.delete("test_key_1").unwrap();
        assert_eq!(storage.retrieve("test_key_1").unwrap(), None);
    }
}

