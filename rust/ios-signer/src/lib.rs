pub mod auth;
pub mod ffi;
pub mod ipa;
pub mod loopback;
pub mod signer;
pub mod storage;

use std::future::Future;
use std::sync::{LazyLock, Once};
use tokio::runtime::{Builder, Runtime};

static INIT_ONCE: Once = Once::new();

static GLOBAL_RUNTIME: LazyLock<Result<Runtime, String>> = LazyLock::new(|| {
    Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("mb-ios-signer")
        .enable_all()
        .build()
        .map_err(|e| format!("初始化签名核心异步运行时失败：{e}"))
});

pub fn ensure_runtime_initialized() {
    INIT_ONCE.call_once(|| {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let _ = isideload::init();
    });
}

/// Runs an async future on the shared multi-threaded Tokio runtime and blocks the calling FFI thread.
pub fn run_async<F, R>(fut: F) -> Result<R, String>
where
    F: Future<Output = R> + Send + 'static,
    R: Send + 'static,
{
    let rt = GLOBAL_RUNTIME.as_ref().map_err(|e| e.clone())?;
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    rt.handle().spawn(async move {
        let res = fut.await;
        let _ = tx.send(res);
    });
    rx.recv()
        .map_err(|_| "签名核心异步任务异常中断，请重试。".to_string())
}

#[cfg(test)]
mod tests {
    use crate::ipa::{
        extract_ipa_streaming, inspect_ipa, is_same_base_bundle_id,
        remove_extensions_from_app_bundle, strip_team_id_suffix,
    };
    use crate::loopback::{DEFAULT_LOOPBACK_IP, parse_loopback_ip};
    use crate::storage::KeychainBridgeStorage;
    use isideload::util::storage::SideloadingStorage;
    use std::io::Write;
    use std::net::{IpAddr, Ipv4Addr};
    use std::path::PathBuf;
    use zip::write::SimpleFileOptions;

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("mb-signer-test-{}-{}", label, uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn build_plist_xml(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut dict = plist::Dictionary::new();
        for (k, v) in entries {
            dict.insert((*k).to_string(), plist::Value::String((*v).to_string()));
        }
        let mut buf = Vec::new();
        plist::to_writer_xml(&mut buf, &plist::Value::Dictionary(dict)).unwrap();
        buf
    }

    fn write_synthetic_ipa(path: &PathBuf, extra_entries: &[(&str, Vec<u8>)]) {
        let file = std::fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default();

        let main_plist = build_plist_xml(&[
            ("CFBundleDisplayName", "错题本"),
            ("CFBundleIdentifier", "com.local.mistakebook"),
            ("CFBundleShortVersionString", "1.2.3"),
            ("CFBundleVersion", "42"),
            ("MinimumOSVersion", "16.0"),
            ("CFBundleExecutable", "App"),
        ]);
        zip.start_file("Payload/App.app/Info.plist", opts).unwrap();
        zip.write_all(&main_plist).unwrap();

        zip.start_file("Payload/App.app/App", opts).unwrap();
        zip.write_all(b"dummy-binary").unwrap();

        for (name, bytes) in extra_entries {
            zip.start_file(*name, opts).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();
    }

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

    #[test]
    fn inspect_ipa_parses_metadata_extensions_and_self_update() {
        let dir = make_temp_dir("inspect-ok");
        let ipa_path = dir.join("Sample.ipa");

        let widget_plist = build_plist_xml(&[
            ("CFBundleDisplayName", "桌面小组件"),
            ("CFBundleIdentifier", "com.local.mistakebook.widget"),
        ]);
        let share_plist = build_plist_xml(&[("CFBundleIdentifier", "com.local.mistakebook.share")]);

        write_synthetic_ipa(
            &ipa_path,
            &[
                (
                    "Payload/App.app/PlugIns/Widget.appex/Info.plist",
                    widget_plist,
                ),
                (
                    "Payload/App.app/PlugIns/Share.appex/Info.plist",
                    share_plist,
                ),
            ],
        );

        let info_self = inspect_ipa(&ipa_path, Some("com.local.mistakebook.A1B2C3D4E5")).unwrap();
        assert_eq!(info_self.app_name, "错题本");
        assert_eq!(info_self.bundle_id, "com.local.mistakebook");
        assert_eq!(info_self.version, "1.2.3");
        assert_eq!(info_self.build_number, "42");
        assert_eq!(info_self.min_os_version, "16.0");
        assert_eq!(info_self.extensions.len(), 2);
        assert!(info_self.is_self_update);
        assert!(info_self.file_size_bytes > 0);

        let info_other = inspect_ipa(&ipa_path, Some("com.other.app.A1B2C3D4E5")).unwrap();
        assert!(!info_other.is_self_update);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn inspect_ipa_blocks_path_traversal_entries() {
        let dir = make_temp_dir("traversal");
        let ipa_path = dir.join("Evil.ipa");

        write_synthetic_ipa(
            &ipa_path,
            &[("Payload/App.app/../../evil.txt", b"boom".to_vec())],
        );

        let err = inspect_ipa(&ipa_path, Some("com.local.mistakebook")).unwrap_err();
        assert!(
            err.contains("路径穿越") || err.contains("非法路径"),
            "unexpected error: {err}"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn self_update_bundle_id_matching_handles_team_suffix() {
        assert_eq!(
            strip_team_id_suffix("com.local.mistakebook.A1B2C3D4E5"),
            "com.local.mistakebook"
        );
        assert_eq!(
            strip_team_id_suffix("com.local.mistakebook.widget"),
            "com.local.mistakebook.widget"
        );
        assert!(is_same_base_bundle_id(
            "com.local.mistakebook",
            Some("com.local.mistakebook.A1B2C3D4E5")
        ));
        assert!(is_same_base_bundle_id(
            "com.local.mistakebook.Z9Y8X7W6V5",
            Some("com.local.mistakebook.A1B2C3D4E5")
        ));
        assert!(!is_same_base_bundle_id(
            "com.local.mistakebook.widget",
            Some("com.local.mistakebook.A1B2C3D4E5")
        ));
        assert!(!is_same_base_bundle_id(
            "com.example.demo",
            Some("com.local.mistakebook.A1B2C3D4E5")
        ));
    }

    #[test]
    fn streaming_extract_and_remove_extensions_strips_plugins() {
        let dir = make_temp_dir("remove-ext");
        let ipa_path = dir.join("ThirdParty.ipa");
        let widget_plist =
            build_plist_xml(&[("CFBundleIdentifier", "com.local.mistakebook.widget")]);
        write_synthetic_ipa(
            &ipa_path,
            &[
                (
                    "Payload/App.app/PlugIns/Widget.appex/Info.plist",
                    widget_plist,
                ),
                (
                    "Payload/App.app/_CodeSignature/CodeResources",
                    b"old-sig".to_vec(),
                ),
            ],
        );

        // 1. 直接跳过扩展解压
        let out_skip = dir.join("out-skip");
        let app_skip = extract_ipa_streaming(&ipa_path, &out_skip, true).unwrap();
        assert!(!app_skip.join("PlugIns").exists());
        assert!(!app_skip.join("_CodeSignature").exists());
        assert!(app_skip.join("Info.plist").is_file());

        // 2. 保留扩展解压后手动调用 remove_extensions_from_app_bundle
        let out_keep = dir.join("out-keep");
        let app_keep = extract_ipa_streaming(&ipa_path, &out_keep, false).unwrap();
        assert!(app_keep.join("PlugIns/Widget.appex/Info.plist").is_file());
        let removed_count = remove_extensions_from_app_bundle(&app_keep).unwrap();
        assert_eq!(removed_count, 1);
        assert!(!app_keep.join("PlugIns").exists());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn loopback_ip_allowlist_is_tightened() {
        assert!(parse_loopback_ip(Some("10.7.0.1")).is_ok());
        assert!(parse_loopback_ip(Some("10.7.0.254")).is_ok());
        assert!(parse_loopback_ip(Some("127.0.0.1")).is_ok());
        assert!(parse_loopback_ip(Some("::1")).is_ok());
        // Disallow general LAN / ULA / public IPs
        assert!(parse_loopback_ip(Some("192.168.1.10")).is_err());
        assert!(parse_loopback_ip(Some("10.0.0.1")).is_err());
        assert!(parse_loopback_ip(Some("10.7.1.1")).is_err());
        assert!(parse_loopback_ip(Some("fd00::1")).is_err());
        assert!(parse_loopback_ip(Some("8.8.8.8")).is_err());
    }

    #[test]
    fn strip_team_suffix_rewrites_plugins_and_watch_recursively() {
        let dir = make_temp_dir("strip-sub-bundles");
        let app_dir = dir.join("App.app");
        let plugin_dir = app_dir.join("PlugIns").join("LiveActivity.appex");
        let ext_dir = app_dir.join("Extensions").join("Share.appex");
        let watch_dir = app_dir.join("Watch").join("WatchApp.app");
        let watch_ext_dir = watch_dir.join("PlugIns").join("WatchExt.appex");
        for d in [&app_dir, &plugin_dir, &ext_dir, &watch_dir, &watch_ext_dir] {
            std::fs::create_dir_all(d).unwrap();
        }

        std::fs::write(
            app_dir.join("Info.plist"),
            build_plist_xml(&[("CFBundleIdentifier", "com.local.mistakebook.A1B2C3D4E5")]),
        )
        .unwrap();
        std::fs::write(
            plugin_dir.join("Info.plist"),
            build_plist_xml(&[(
                "CFBundleIdentifier",
                "com.local.mistakebook.A1B2C3D4E5.LiveActivity",
            )]),
        )
        .unwrap();
        std::fs::write(
            ext_dir.join("Info.plist"),
            build_plist_xml(&[(
                "CFBundleIdentifier",
                "com.local.mistakebook.share.A1B2C3D4E5",
            )]),
        )
        .unwrap();
        std::fs::write(
            watch_dir.join("Info.plist"),
            build_plist_xml(&[
                (
                    "CFBundleIdentifier",
                    "com.local.mistakebook.A1B2C3D4E5.watchkitapp",
                ),
                (
                    "WKCompanionAppBundleIdentifier",
                    "com.local.mistakebook.A1B2C3D4E5",
                ),
            ]),
        )
        .unwrap();
        std::fs::write(
            watch_ext_dir.join("Info.plist"),
            build_plist_xml(&[(
                "CFBundleIdentifier",
                "com.local.mistakebook.A1B2C3D4E5.watchkitapp.watchkitextension",
            )]),
        )
        .unwrap();

        crate::signer::strip_team_suffix_in_app(&app_dir, "A1B2C3D4E5").unwrap();

        let read_key = |p: PathBuf, key: &str| -> String {
            let v: plist::Value = plist::from_file(p).unwrap();
            v.as_dictionary()
                .unwrap()
                .get(key)
                .unwrap()
                .as_string()
                .unwrap()
                .to_string()
        };

        assert_eq!(
            read_key(app_dir.join("Info.plist"), "CFBundleIdentifier"),
            "com.local.mistakebook"
        );
        assert_eq!(
            read_key(plugin_dir.join("Info.plist"), "CFBundleIdentifier"),
            "com.local.mistakebook.LiveActivity"
        );
        assert_eq!(
            read_key(ext_dir.join("Info.plist"), "CFBundleIdentifier"),
            "com.local.mistakebook.share"
        );
        assert_eq!(
            read_key(watch_dir.join("Info.plist"), "CFBundleIdentifier"),
            "com.local.mistakebook.watchkitapp"
        );
        assert_eq!(
            read_key(
                watch_dir.join("Info.plist"),
                "WKCompanionAppBundleIdentifier"
            ),
            "com.local.mistakebook"
        );
        assert_eq!(
            read_key(watch_ext_dir.join("Info.plist"), "CFBundleIdentifier"),
            "com.local.mistakebook.watchkitapp.watchkitextension"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn inspect_ipa_scans_watch_and_extensions() {
        let dir = make_temp_dir("inspect-watch-ext");
        let ipa_path = dir.join("WatchAndExt.ipa");
        let ext_plist = build_plist_xml(&[
            ("CFBundleDisplayName", "ExtraExt"),
            ("CFBundleIdentifier", "com.local.mistakebook.extra"),
        ]);
        let watch_plist = build_plist_xml(&[
            ("CFBundleDisplayName", "WatchApp"),
            ("CFBundleIdentifier", "com.local.mistakebook.watchkitapp"),
        ]);
        write_synthetic_ipa(
            &ipa_path,
            &[
                (
                    "Payload/App.app/Extensions/Extra.appex/Info.plist",
                    ext_plist,
                ),
                ("Payload/App.app/Watch/WatchApp.app/Info.plist", watch_plist),
            ],
        );

        let info = inspect_ipa(&ipa_path, Some("com.local.mistakebook")).unwrap();
        assert_eq!(info.extensions.len(), 2);
        assert!(
            info.extensions
                .iter()
                .any(|s| s.contains("com.local.mistakebook.extra"))
        );
        assert!(
            info.extensions
                .iter()
                .any(|s| s.contains("com.local.mistakebook.watchkitapp"))
        );

        let _ = std::fs::remove_dir_all(dir);
    }
}
