use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

use mistake_core::backup::{
    SyncManifest, export_backup_zip, import_backup_zip, validate_backup_question,
};
use mistake_core::db::{DEFAULT_NEW_BLOB_GRACE_MS, MistakeCoreStore};
use mistake_core::ink_crop::{
    InkCropOptions, PixelRect, bridge_thin_stroke_gaps, compute_ink_aware_expanded_crop_rect,
    compute_otsu_threshold, is_printed_dark_ink_pixel,
};
use mistake_core::question_merge::{
    DraftFigure, DraftQuestion, LayoutQuestionBox, XyCutOptions,
    detect_cross_page_continuation_heuristic, merge_adjacent_draft_questions,
    merge_selected_questions_on_page, post_process_layout_boxes, sort_layout_boxes_by_xy_cut,
};
use mistake_core::sync::{
    MAX_SYNC_LISTING_BYTES, canonical_question_fingerprint_str, is_allowed_sync_url_str,
    merge_question_lists, parse_webdav_propfind_blob_keys, run_cloud_sync_blocking,
    test_sync_connection_blocking,
};
use mistake_core::types::{
    BBox, CleanMode, CoreError, FigureItem, FigureRenderMode, FolderItem, MistakeQuestion,
    RenderMode, SupabaseSyncSettings, SyncProviderKind, SyncSettings, WebDavSyncSettings,
    is_valid_blob_key_str, is_valid_sha256_hex_str, now_epoch_ms, sha256_hex,
    validate_raster_image_bytes,
};
use mistake_core::vlm::{
    DEFAULT_GEMINI_MODEL, FileSliceSpec, Gemma4Model, MAX_VLM_RESPONSE_BYTES, VlmBatchImageRequest,
    VlmProtocol, VlmRequestConfig, build_gemini_endpoint, format_friendly_vlm_error_message,
    gemma4_model_spec, list_gemma4_model_specs, parse_retry_after_header_ms,
    redact_sensitive_detail, run_vlm_batch_blocking, validate_vlm_model_name,
};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

fn sample_png() -> Vec<u8> {
    vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
        b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
        0x77, 0x53, 0xDE,
    ]
}

fn sample_jpeg() -> Vec<u8> {
    vec![
        0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01,
    ]
}

fn sample_question(id: &str, src_key: &str, updated_at: i64, deleted: bool) -> MistakeQuestion {
    MistakeQuestion {
        id: id.to_string(),
        source_blob_key: src_key.to_string(),
        render_mode: RenderMode::Hybrid,
        question_bbox: BBox {
            ymin: 100,
            xmin: 50,
            ymax: 400,
            xmax: 900,
        },
        cropped_question_blob_key: None,
        crop_clean_mode: Some(CleanMode::RemoveRedBlue),
        markdown_content: "1. Find $x$ if $2x + 3 = 7$.".to_string(),
        figures: vec![FigureItem {
            id: "FIG_0".to_string(),
            bbox: BBox {
                ymin: 150,
                xmin: 100,
                ymax: 300,
                xmax: 400,
            },
            clean_mode: CleanMode::Original,
            blob_key: src_key.to_string(),
            smiles: None,
            render_mode: Some(FigureRenderMode::Image),
        }],
        subject: "数学".to_string(),
        folder_id: Some("folder_1".to_string()),
        tags: vec!["algebra".to_string(), "linear".to_string()],
        answer_space_mm: 35.0,
        user_note: Some("Check sign".to_string()),
        ai_analysis: None,
        created_at: 1000,
        updated_at,
        deleted,
    }
}

#[test]
fn blob_magic_bytes_accept_raster_and_reject_svg_and_html() {
    assert!(validate_raster_image_bytes(&sample_png()).valid);
    assert_eq!(
        validate_raster_image_bytes(&sample_png())
            .mime_type
            .as_deref(),
        Some("image/png")
    );
    assert!(validate_raster_image_bytes(&sample_jpeg()).valid);
    assert!(validate_raster_image_bytes(b"GIF89a\x01\x00\x01\x00").valid);
    assert!(validate_raster_image_bytes(b"RIFF\x20\x00\x00\x00WEBPvp8 ").valid);
    let mut bmp40 = vec![0u8; 18];
    bmp40[0..2].copy_from_slice(b"BM");
    bmp40[14..18].copy_from_slice(&40u32.to_le_bytes());
    assert!(validate_raster_image_bytes(&bmp40).valid);
    assert!(validate_raster_image_bytes(b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00").valid);
    assert!(validate_raster_image_bytes(b"\x00\x00\x00\x18ftypavif\x00\x00\x00\x00").valid);

    assert!(!validate_raster_image_bytes(b"").valid);
    assert!(!validate_raster_image_bytes(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>").valid);
    assert!(!validate_raster_image_bytes(b"<?xml version='1.0'?><svg></svg>").valid);
    assert!(!validate_raster_image_bytes(b"  <!DOCTYPE html><html><body>hi</body></html>").valid);
    assert!(!validate_raster_image_bytes(b"not an image").valid);
}

#[test]
fn blob_key_and_sha256_validators_are_strict() {
    assert!(is_valid_blob_key_str("page_123-abc.png"));
    assert!(!is_valid_blob_key_str(""));
    assert!(!is_valid_blob_key_str(".."));
    assert!(!is_valid_blob_key_str("../secret.png"));
    assert!(!is_valid_blob_key_str("dir/file.png"));
    assert!(!is_valid_blob_key_str("a\\b.png"));

    let valid_hash = "a".repeat(64);
    let upper_hash = "A".repeat(64);
    assert!(is_valid_sha256_hex_str(&valid_hash));
    assert!(!is_valid_sha256_hex_str(&upper_hash));
    assert!(!is_valid_sha256_hex_str("deadbeef"));
}

#[test]
fn sqlite_crud_and_independent_new_blob_grace_window() {
    let dir = tempfile::tempdir().unwrap();
    let store = MistakeCoreStore::open(
        dir.path().join("mistake.db").to_string_lossy().into(),
        dir.path().join("blobs").to_string_lossy().into(),
    )
    .unwrap();

    // Reject SVG into sandbox blob store
    assert!(matches!(
        store.save_blob(
            "bad.svg".into(),
            b"<svg></svg>".to_vec(),
            Some("image/svg+xml".into())
        ),
        Err(CoreError::Security { .. })
    ));
    // Reject path traversal
    assert!(matches!(
        store.save_blob("../escape.png".into(), sample_png(), None),
        Err(CoreError::Security { .. })
    ));

    let folder = FolderItem {
        id: "folder_1".into(),
        name: "高二化学".into(),
        color: Some("#2563EB".into()),
        created_at: 1000,
        updated_at: 1000,
        deleted: false,
    };
    store.upsert_folder(folder).unwrap();
    assert_eq!(store.list_folders(false).unwrap().len(), 1);

    let png = sample_png();
    let meta = store
        .save_blob("img_ref.png".into(), png.clone(), None)
        .unwrap();
    assert_eq!(meta.sha256, sha256_hex(&png));
    assert_eq!(store.read_blob("img_ref.png".into()).unwrap().unwrap(), png);

    let q = sample_question("q_1", "img_ref.png", 2000, false);
    store.upsert_question(q.clone()).unwrap();
    assert_eq!(store.get_question("q_1".into()).unwrap().unwrap().id, "q_1");

    // Save an orphan blob right now (freshly created)
    store
        .save_blob("orphan_fresh.png".into(), sample_jpeg(), None)
        .unwrap();

    // Passing grace_period_ms = Some(0) MUST NOT disable the 10-minute new-blob grace window
    let now = now_epoch_ms();
    let r1 = store.gc_orphan_blobs_at(now, Some(0), None).unwrap();
    assert_eq!(r1.deleted_count, 0);
    assert!(
        store
            .read_blob("orphan_fresh.png".into())
            .unwrap()
            .is_some()
    );

    // After 11 minutes, orphan is swept while referenced blob stays protected
    let r2 = store
        .gc_orphan_blobs_at(now + DEFAULT_NEW_BLOB_GRACE_MS + 60_000, Some(0), None)
        .unwrap();
    assert_eq!(r2.deleted_count, 1);
    assert_eq!(r2.kept_referenced_count, 1);
    assert!(
        store
            .read_blob("orphan_fresh.png".into())
            .unwrap()
            .is_none()
    );
    assert!(store.read_blob("img_ref.png".into()).unwrap().is_some());

    // GC suspension lock blocks sweeping even with zero grace
    store
        .save_blob("orphan_locked.png".into(), sample_jpeg(), None)
        .unwrap();
    store
        .with_gc_suspended(|| {
            let r = store.gc_orphan_blobs_at(now + 999_999_999, Some(0), Some(0))?;
            assert_eq!(r.deleted_count, 0);
            Ok(())
        })
        .unwrap();
    assert!(
        store
            .read_blob("orphan_locked.png".into())
            .unwrap()
            .is_some()
    );
}

#[test]
fn zip_backup_roundtrip_and_security_defenses() {
    let dir_a = tempfile::tempdir().unwrap();
    let store_a = MistakeCoreStore::open(
        dir_a.path().join("a.db").to_string_lossy().into(),
        dir_a.path().join("blobs_a").to_string_lossy().into(),
    )
    .unwrap();
    store_a
        .save_blob("fig_1.png".into(), sample_png(), None)
        .unwrap();
    store_a
        .upsert_question(sample_question("q_zip_1", "fig_1.png", 5000, false))
        .unwrap();
    store_a
        .upsert_folder(FolderItem {
            id: "folder_1".into(),
            name: "错题本".into(),
            color: Some("#10B981".into()),
            created_at: 1000,
            updated_at: 5000,
            deleted: false,
        })
        .unwrap();

    let zip_path = dir_a.path().join("backup.zip");
    let exported = export_backup_zip(&store_a, &zip_path).unwrap();
    assert_eq!(exported.total_questions, 1);
    assert_eq!(exported.active_questions, 1);
    assert_eq!(exported.blob_count, 1);
    assert!(exported.missing_local_blobs.is_empty());

    let dir_b = tempfile::tempdir().unwrap();
    let store_b = MistakeCoreStore::open(
        dir_b.path().join("b.db").to_string_lossy().into(),
        dir_b.path().join("blobs_b").to_string_lossy().into(),
    )
    .unwrap();
    let imported = import_backup_zip(&store_b, &zip_path, false).unwrap();
    assert_eq!(imported.added_questions, 1);
    assert_eq!(imported.imported_blobs, 1);
    assert_eq!(
        store_b
            .get_question("q_zip_1".into())
            .unwrap()
            .unwrap()
            .subject,
        "数学"
    );
    assert!(store_b.read_blob("fig_1.png".into()).unwrap().is_some());

    // Reject path traversal entry inside ZIP
    let evil_zip = dir_a.path().join("evil_traversal.zip");
    {
        let f = std::fs::File::create(&evil_zip).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file(
            "../evil.txt",
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )
        .unwrap();
        zw.write_all(b"pwn").unwrap();
        zw.finish().unwrap();
    }
    assert!(matches!(
        import_backup_zip(&store_b, &evil_zip, false),
        Err(CoreError::Security { .. })
    ));

    // Reject SVG disguised inside backup blobs/
    let svg_zip = dir_a.path().join("evil_svg.zip");
    {
        let f = std::fs::File::create(&svg_zip).unwrap();
        let mut zw = ZipWriter::new(f);
        let q = sample_question("q_svg", "evil.png", 9000, false);
        let manifest = SyncManifest {
            version: 1,
            updated_at: 9000,
            revision: Some(1),
            questions: vec![q],
            folders: None,
            blob_sha256: None,
        };
        zw.start_file(
            "manifest.json",
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
        )
        .unwrap();
        zw.write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        zw.start_file(
            "blobs/evil.png",
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )
        .unwrap();
        zw.write_all(b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>")
            .unwrap();
        zw.finish().unwrap();
    }
    assert!(matches!(
        import_backup_zip(&store_b, &svg_zip, false),
        Err(CoreError::Security { .. })
    ));

    // Length cap validation on oversized question id / tags / markdown
    let mut bad_q = sample_question(&"x".repeat(200), "fig_1.png", 1000, false);
    assert!(validate_backup_question(&bad_q, 0).is_err());
    bad_q.id = "ok_id".into();
    bad_q.tags = (0..100).map(|i| format!("t{i}")).collect();
    assert!(validate_backup_question(&bad_q, 0).is_err());
    bad_q.tags.clear();
    bad_q.markdown_content = "a".repeat(250_000);
    assert!(validate_backup_question(&bad_q, 0).is_err());
}

#[test]
fn sync_url_fingerprint_and_equal_timestamp_tombstone_convergence() {
    assert!(is_allowed_sync_url_str("https://dav.jianguoyun.com/dav/"));
    assert!(is_allowed_sync_url_str("http://localhost:8080/dav"));
    assert!(is_allowed_sync_url_str("http://127.0.0.1:9000"));
    assert!(is_allowed_sync_url_str("http://192.168.1.42:5244"));
    assert!(!is_allowed_sync_url_str("http://example.com/dav"));
    assert!(!is_allowed_sync_url_str("ftp://example.com/dav"));
    assert!(!is_allowed_sync_url_str("javascript:alert(1)"));

    let mut q1 = sample_question("q_fp", "img_1.png", 1000, false);
    q1.tags = vec!["b".into(), "a".into(), "a".into()];
    let mut q2 = q1.clone();
    q2.tags = vec!["a".into(), "b".into()];
    assert_eq!(
        canonical_question_fingerprint_str(&q1),
        canonical_question_fingerprint_str(&q2)
    );

    // Equal-timestamp tombstone convergence (NO timestamp bump!)
    let alive = sample_question("q_tomb", "img_1.png", 5000, false);
    let dead = sample_question("q_tomb", "img_1.png", 5000, true);

    let m1 = merge_question_lists(std::slice::from_ref(&alive), std::slice::from_ref(&dead));
    assert_eq!(m1.merged.len(), 1);
    assert!(m1.merged[0].deleted);
    assert_eq!(m1.merged[0].updated_at, 5000);

    let m2 = merge_question_lists(std::slice::from_ref(&dead), std::slice::from_ref(&alive));
    assert_eq!(m2.merged.len(), 1);
    assert!(m2.merged[0].deleted);
    assert_eq!(m2.merged[0].updated_at, 5000);

    let m3 = merge_question_lists(std::slice::from_ref(&dead), std::slice::from_ref(&dead));
    assert_eq!(m3.unchanged_count, 1);
    assert!(m3.to_update_local.is_empty());

    // PROPFIND XML parsing
    let xml = r#"<?xml version="1.0" encoding="utf-8"?>
    <d:multistatus xmlns:d="DAV:">
      <d:response><d:href>/dav/blobs/</d:href></d:response>
      <d:response><d:href>/dav/blobs/img_1.png</d:href></d:response>
      <d:response><d:href>/dav/blobs/bad%2Ftraversal.png</d:href></d:response>
    </d:multistatus>"#;
    let keys = parse_webdav_propfind_blob_keys(xml).unwrap();
    assert!(keys.contains("img_1.png"));
    assert_eq!(keys.len(), 1);
    assert!(parse_webdav_propfind_blob_keys("<broken").is_err());
}

fn spawn_mock_http_server(
    handler: impl Fn(&str, &str, &str, &str) -> (u16, Vec<(String, String)>, String)
    + Send
    + Sync
    + 'static,
) -> (String, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    listener.set_nonblocking(false).unwrap();
    let handler = Arc::new(handler);
    let url = format!("http://{addr}");
    let handle = thread::spawn(move || {
        for stream in listener.incoming().take(12) {
            let Ok(mut s) = stream else { break };
            let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(2)));
            let mut buf = vec![0u8; 65536];
            let Ok(n) = s.read(&mut buf) else { continue };
            if n == 0 {
                continue;
            }
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let mut parts = req.split("\r\n\r\n");
            let head = parts.next().unwrap_or("");
            let body = parts.next().unwrap_or("");
            let mut lines = head.lines();
            let req_line = lines.next().unwrap_or("");
            let mut rl = req_line.split_whitespace();
            let method = rl.next().unwrap_or("");
            let path = rl.next().unwrap_or("");
            let (status, headers, resp_body) = handler(method, path, head, body);
            let reason = match status {
                200 => "OK",
                201 => "Created",
                207 => "Multi-Status",
                412 => "Precondition Failed",
                429 => "Too Many Requests",
                500 => "Internal Server Error",
                _ => "Status",
            };
            let mut resp = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
                resp_body.len()
            );
            for (k, v) in headers {
                resp.push_str(&format!("{k}: {v}\r\n"));
            }
            resp.push_str("\r\n");
            resp.push_str(&resp_body);
            let _ = s.write_all(resp.as_bytes());
        }
    });
    (url, handle)
}

#[test]
fn webdav_propfind_error_aborts_and_etag_conflict_retries() {
    // 1) PROPFIND 500 fails immediately
    let (err_url, _h1) = spawn_mock_http_server(|method, _path, _head, _body| {
        if method == "PROPFIND" {
            return (500, vec![], "boom".into());
        }
        (404, vec![], "".into())
    });
    let dir = tempfile::tempdir().unwrap();
    let store = MistakeCoreStore::open(
        dir.path().join("db.sqlite").to_string_lossy().into(),
        dir.path().join("blobs").to_string_lossy().into(),
    )
    .unwrap();
    let err_settings = SyncSettings {
        active_provider: SyncProviderKind::WebDav,
        webdav: Some(WebDavSyncSettings {
            url: err_url,
            username: "u".into(),
            password: "p".into(),
            remote_dir: "mistake".into(),
        }),
        supabase: None,
        last_sync_at: None,
    };
    assert!(matches!(
        run_cloud_sync_blocking(&store, &err_settings),
        Err(CoreError::Network { .. })
    ));

    // 2) First PUT returns 412 conflict, retry succeeds
    let put_calls = Arc::new(AtomicUsize::new(0));
    let put_calls_cl = Arc::clone(&put_calls);
    let (ok_url, _h2) = spawn_mock_http_server(move |method, path, _head, _body| {
        if method == "PROPFIND" {
            let xml = r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>"#;
            return (
                207,
                vec![("Content-Type".into(), "application/xml".into())],
                xml.into(),
            );
        }
        if method == "MKCOL" {
            return (201, vec![], "".into());
        }
        if method == "GET" && path.ends_with("manifest.json") {
            let m = serde_json::json!({
                "version": 1,
                "updatedAt": 1000,
                "revision": 1,
                "questions": []
            })
            .to_string();
            return (
                200,
                vec![
                    ("Content-Type".into(), "application/json".into()),
                    ("ETag".into(), "\"v1\"".into()),
                ],
                m,
            );
        }
        if method == "PUT" && path.ends_with("manifest.json") {
            let n = put_calls_cl.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                return (412, vec![], "conflict".into());
            }
            return (200, vec![("ETag".into(), "\"v2\"".into())], "".into());
        }
        (404, vec![], "".into())
    });

    let ok_settings = SyncSettings {
        active_provider: SyncProviderKind::WebDav,
        webdav: Some(WebDavSyncSettings {
            url: ok_url,
            username: "u".into(),
            password: "p".into(),
            remote_dir: "mistake".into(),
        }),
        supabase: None,
        last_sync_at: None,
    };
    let report = run_cloud_sync_blocking(&store, &ok_settings).unwrap();
    assert_eq!(report.status, "success");
    assert!(put_calls.load(Ordering::SeqCst) >= 2);
}

#[test]
fn supabase_list_error_aborts_sync() {
    let (sb_url, _h) = spawn_mock_http_server(|_method, _path, _head, _body| {
        (500, vec![], "storage error".into())
    });
    let dir = tempfile::tempdir().unwrap();
    let store = MistakeCoreStore::open(
        dir.path().join("db.sqlite").to_string_lossy().into(),
        dir.path().join("blobs").to_string_lossy().into(),
    )
    .unwrap();
    let settings = SyncSettings {
        active_provider: SyncProviderKind::Supabase,
        webdav: None,
        supabase: Some(SupabaseSyncSettings {
            url: sb_url,
            anon_key: "anon-test".into(),
            bucket: "mistake-book".into(),
        }),
        last_sync_at: None,
    };
    assert!(matches!(
        run_cloud_sync_blocking(&store, &settings),
        Err(CoreError::Network { .. })
    ));
}

#[test]
fn ink_crop_helpers_walls_and_wide_anti_truncation() {
    // Printed ink rejects red & blue handwriting
    assert!(is_printed_dark_ink_pixel(30, 30, 30, 158));
    assert!(!is_printed_dark_ink_pixel(180, 40, 40, 158));
    assert!(!is_printed_dark_ink_pixel(40, 60, 180, 158));

    // Otsu separates dark text (20) from paper (240)
    let mut gray = vec![240u8; 200];
    for px in gray.iter_mut().take(40) {
        *px = 20;
    }
    let thresh = compute_otsu_threshold(&gray);
    assert!(thresh > 20 && thresh < 240);

    // Stroke gap bridge fills 1px break
    let mut mask = vec![0u8; 25];
    mask[2 * 5 + 1] = 1;
    mask[2 * 5 + 3] = 1;
    let bridged = bridge_thin_stroke_gaps(&mask, 5, 5);
    assert_eq!(bridged[2 * 5 + 2], 1);

    // Wide synthesis route respects (1) bottom_hard_stop_y
    let w = 420u32;
    let h = 300u32;
    let mut rgba = vec![255u8; (w * h * 4) as usize];
    for y in 40..200 {
        for x in 40..360 {
            if (x == 40 || x == 359 || y == 40 || y == 199) || (y == 120 && x % 4 == 0) {
                let p = ((y * w + x) * 4) as usize;
                rgba[p] = 20;
                rgba[p + 1] = 20;
                rgba[p + 2] = 20;
            }
        }
    }
    // Lower "(1)" line starting at y=220
    for y in 220..240 {
        for x in 40..340 {
            if (x / 10) % 2 == 0 {
                let p = ((y * w + x) * 4) as usize;
                rgba[p] = 20;
                rgba[p + 1] = 20;
                rgba[p + 2] = 20;
            }
        }
    }
    let res = compute_ink_aware_expanded_crop_rect(
        &rgba,
        w,
        h,
        PixelRect {
            x: 40,
            y: 40,
            width: 320,
            height: 210,
        },
        &InkCropOptions {
            bottom_hard_stop_y: Some(212),
            ..Default::default()
        },
    );
    assert!(res.is_wide_diagram);
    assert!(res.rect.y + res.rect.height <= 213);
    assert!(res.rect.width >= 300);
}

fn draft_q(temp_id: &str, label: Option<&str>, md: &str, figs: Vec<DraftFigure>) -> DraftQuestion {
    DraftQuestion {
        temp_id: temp_id.into(),
        label: label.map(str::to_string),
        question_bbox: BBox {
            ymin: 100,
            xmin: 50,
            ymax: 250,
            xmax: 450,
        },
        render_mode: RenderMode::Hybrid,
        crop_clean_mode: None,
        subject: "化学".into(),
        tags: vec!["organic".into()],
        markdown_content: md.into(),
        figures: figs,
        answer_space_mm: 35.0,
        is_marked: false,
        mark_reason: None,
        selected: true,
    }
}

#[test]
fn question_merge_continuation_choice_antisplit_and_xy_cut() {
    let fig0 = DraftFigure {
        id: "FIG_0".into(),
        bbox: BBox {
            ymin: 120,
            xmin: 60,
            ymax: 180,
            xmax: 180,
        },
        clean_mode: CleanMode::Original,
        blob_key: Some("k0".into()),
        smiles: None,
        render_mode: None,
    };
    let fig1 = DraftFigure {
        id: "FIG_1".into(),
        bbox: BBox {
            ymin: 200,
            xmin: 60,
            ymax: 260,
            xmax: 180,
        },
        clean_mode: CleanMode::Original,
        blob_key: Some("k1".into()),
        smiles: None,
        render_mode: None,
    };

    // Adjacent cross-page merge remaps FIG_0/FIG_1 without chain overwrite
    let prev = draft_q(
        "p1",
        Some("12."),
        "合成路线如下：{{FIG_0}}",
        vec![fig0.clone()],
    );
    let next = draft_q(
        "p2",
        Some("(1)"),
        "(1) 根据 {{FIG_0}} 和 {{FIG_1}} 回答问题。",
        vec![fig0.clone(), fig1.clone()],
    );
    assert!(detect_cross_page_continuation_heuristic(&prev, &next));
    let merged = merge_adjacent_draft_questions(&prev, &next, true);
    assert_eq!(merged.figures.len(), 3);
    assert!(merged.markdown_content.contains("{{FIG_1}}"));
    assert!(merged.markdown_content.contains("{{FIG_2}}"));

    // Multi-question selection merge deduplicates overlapping figures
    let mut dup_next = draft_q("q2", None, "", vec![fig0]);
    dup_next.question_bbox = BBox {
        ymin: 260,
        xmin: 50,
        ymax: 380,
        xmax: 450,
    };
    let sel = merge_selected_questions_on_page(&[prev, dup_next], &[]).unwrap();
    assert_eq!(sel.merged_question.figures.len(), 1);
    assert_eq!(sel.merged_question.question_bbox.ymax, 380);

    // Choice anti-split + pure-diagram + subquestion fusion
    let layout = vec![
        LayoutQuestionBox {
            id: Some("hdr".into()),
            label: Some("【规律方法】".into()),
            bbox: BBox {
                ymin: 0,
                xmin: 0,
                ymax: 40,
                xmax: 500,
            },
            figure_bboxes: vec![],
            is_marked: false,
            mark_reason: None,
        },
        LayoutQuestionBox {
            id: Some("q1".into()),
            label: Some("1.".into()),
            bbox: BBox {
                ymin: 100,
                xmin: 50,
                ymax: 200,
                xmax: 450,
            },
            figure_bboxes: vec![],
            is_marked: false,
            mark_reason: None,
        },
        LayoutQuestionBox {
            id: Some("optA".into()),
            label: Some("A.".into()),
            bbox: BBox {
                ymin: 205,
                xmin: 55,
                ymax: 235,
                xmax: 440,
            },
            figure_bboxes: vec![],
            is_marked: false,
            mark_reason: None,
        },
        LayoutQuestionBox {
            id: Some("diag".into()),
            label: None,
            bbox: BBox {
                ymin: 300,
                xmin: 50,
                ymax: 420,
                xmax: 450,
            },
            figure_bboxes: vec![BBox {
                ymin: 310,
                xmin: 60,
                ymax: 410,
                xmax: 440,
            }],
            is_marked: false,
            mark_reason: None,
        },
        LayoutQuestionBox {
            id: Some("sub1".into()),
            label: Some("(1)".into()),
            bbox: BBox {
                ymin: 430,
                xmin: 55,
                ymax: 500,
                xmax: 445,
            },
            figure_bboxes: vec![],
            is_marked: false,
            mark_reason: None,
        },
    ];
    let processed = post_process_layout_boxes(&layout);
    assert_eq!(processed.len(), 2);
    assert_eq!(processed[0].bbox.ymax, 235);
    assert_eq!(processed[1].bbox.ymin, 300);
    assert_eq!(processed[1].bbox.ymax, 500);

    // XY-Cut: full-width header, then left col top->bottom, then right col top->bottom
    let items = vec![
        LayoutQuestionBox {
            id: Some("R1".into()),
            label: None,
            bbox: BBox {
                ymin: 150,
                xmin: 550,
                ymax: 300,
                xmax: 950,
            },
            figure_bboxes: vec![],
            is_marked: false,
            mark_reason: None,
        },
        LayoutQuestionBox {
            id: Some("L2".into()),
            label: None,
            bbox: BBox {
                ymin: 350,
                xmin: 50,
                ymax: 500,
                xmax: 450,
            },
            figure_bboxes: vec![],
            is_marked: false,
            mark_reason: None,
        },
        LayoutQuestionBox {
            id: Some("H".into()),
            label: None,
            bbox: BBox {
                ymin: 20,
                xmin: 50,
                ymax: 110,
                xmax: 950,
            },
            figure_bboxes: vec![],
            is_marked: false,
            mark_reason: None,
        },
        LayoutQuestionBox {
            id: Some("L1".into()),
            label: None,
            bbox: BBox {
                ymin: 150,
                xmin: 50,
                ymax: 300,
                xmax: 450,
            },
            figure_bboxes: vec![],
            is_marked: false,
            mark_reason: None,
        },
    ];
    let sorted = sort_layout_boxes_by_xy_cut(&items, &XyCutOptions::default());
    let ids: Vec<&str> = sorted.iter().map(|i| i.id.as_deref().unwrap()).collect();
    // With a clean horizontal gap between y=300 and y=350, band Y-cut yields [H], [L1, R1], [L2]
    assert_eq!(ids, vec!["H", "L1", "R1", "L2"]);

    // When right column spans across both left-column rows, XY-Cut yields left column first: H, L1, L2, R1
    let mut items_col = items;
    items_col[0].bbox.ymax = 480;
    let sorted_col = sort_layout_boxes_by_xy_cut(&items_col, &XyCutOptions::default());
    let ids_col: Vec<&str> = sorted_col
        .iter()
        .map(|i| i.id.as_deref().unwrap())
        .collect();
    assert_eq!(ids_col, vec!["H", "L1", "L2", "R1"]);
}

#[test]
fn vlm_defaults_gemma4_specs_retry_after_and_batch_orchestrator() {
    assert_eq!(DEFAULT_GEMINI_MODEL, "gemini-helium");
    let ep = build_gemini_endpoint("https://generativelanguage.googleapis.com", "");
    assert!(ep.contains("models/gemini-helium:generateContent"));
    assert!(!ep.contains("gemini-2.5-flash"));

    let specs = list_gemma4_model_specs();
    assert_eq!(specs.len(), 5);
    assert_eq!(
        gemma4_model_spec(Gemma4Model::Size26bMoe).active_params,
        "4B active"
    );
    assert_eq!(
        gemma4_model_spec(Gemma4Model::Size31b).context_window_tokens,
        262_144
    );
    assert_eq!(
        gemma4_model_spec(Gemma4Model::E2b).context_window_tokens,
        131_072
    );

    assert_eq!(parse_retry_after_header_ms("3", 1000), Some(3000));
    assert_eq!(parse_retry_after_header_ms("999", 1000), Some(30_000));
    let target_ms = 1_700_000_005_000i64;
    let http_date = httpdate::fmt_http_date(
        std::time::UNIX_EPOCH + std::time::Duration::from_millis(target_ms as u64),
    );
    assert_eq!(
        parse_retry_after_header_ms(&http_date, 1_700_000_000_000),
        Some(5000)
    );

    let friendly = format_friendly_vlm_error_message(
        Some(400),
        "bad key=AIzaSecret123&foo=1 Bearer eySecretTok sk-1234567890abcdef",
    );
    assert!(!friendly.contains("AIzaSecret123"));
    assert!(!friendly.contains("eySecretTok"));
    assert!(!friendly.contains("sk-1234567890abcdef"));

    // Reject non-local HTTP VLM base_url
    let insecure_cfg = VlmRequestConfig {
        protocol: VlmProtocol::OpenAi,
        base_url: "http://api.example.com/v1".into(),
        api_key: "k".into(),
        model: "m".into(),
        max_concurrency: 2,
        timeout_secs: 10,
        max_retries: 0,
    };
    assert!(matches!(
        run_vlm_batch_blocking(&insecure_cfg, vec![]),
        Err(CoreError::Security { .. })
    ));

    // Mock Gemini 429 Retry-After: 0 -> 200 OK with FileSliceSpec
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_cl = Arc::clone(&calls);
    let (mock_url, _h) = spawn_mock_http_server(move |method, _path, _head, body| {
        assert_eq!(method, "POST");
        assert!(body.contains("pages 2-4"));
        let n = calls_cl.fetch_add(1, Ordering::SeqCst);
        if n == 0 {
            return (
                429,
                vec![("Retry-After".into(), "0".into())],
                "rate limited".into(),
            );
        }
        let resp = serde_json::json!({
            "candidates": [{
                "content": { "parts": [{ "text": "recognized text" }] }
            }]
        })
        .to_string();
        (
            200,
            vec![("Content-Type".into(), "application/json".into())],
            resp,
        )
    });
    let cfg = VlmRequestConfig {
        protocol: VlmProtocol::Gemini,
        base_url: mock_url,
        api_key: "test-key".into(),
        model: "gemini-helium".into(),
        max_concurrency: 2,
        timeout_secs: 10,
        max_retries: 2,
    };
    let results = run_vlm_batch_blocking(
        &cfg,
        vec![VlmBatchImageRequest {
            request_id: "r1".into(),
            prompt: "OCR this page".into(),
            image_bytes: sample_png(),
            mime_type: "image/png".into(),
            file_slice: Some(FileSliceSpec {
                start_page: 2,
                end_page: 4,
                chunk_index: Some(0),
            }),
        }],
    )
    .unwrap();
    assert_eq!(results.len(), 1);
    assert!(results[0].ok);
    assert_eq!(results[0].text.as_deref(), Some("recognized text"));
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn security_url_ssrf_and_redirect_refusal() {
    // Cloud metadata, unspecified, multicast, and embedded userinfo must be rejected
    assert!(!is_allowed_sync_url_str(
        "http://169.254.169.254/latest/meta-data/"
    ));
    assert!(!is_allowed_sync_url_str(
        "https://169.254.169.254/latest/meta-data/"
    ));
    assert!(!is_allowed_sync_url_str(
        "http://169.254.170.2/v2/credentials"
    ));
    assert!(!is_allowed_sync_url_str("http://0.0.0.0:8080/dav"));
    assert!(!is_allowed_sync_url_str(
        "https://user:pass@dav.example.com/dav/"
    ));
    assert!(!is_allowed_sync_url_str("http://[::ffff:169.254.169.254]/"));
    // Legitimate self-hosted local/LAN & HTTPS remain allowed
    assert!(is_allowed_sync_url_str("https://dav.jianguoyun.com/dav/"));
    assert!(is_allowed_sync_url_str("http://127.0.0.1:9000/dav"));
    assert!(is_allowed_sync_url_str("http://192.168.1.42:5244/dav"));

    // Spawn a target server that MUST NOT receive any redirected request
    let target_hits = Arc::new(AtomicUsize::new(0));
    let target_hits_cl = Arc::clone(&target_hits);
    let (target_url, _target_h) = spawn_mock_http_server(move |_m, _p, _h, _b| {
        target_hits_cl.fetch_add(1, Ordering::SeqCst);
        (200, vec![], "leaked".into())
    });

    // Spawn a redirector returning 302 Location: <target_url>
    let redir_dest = target_url.clone();
    let (redir_url, _redir_h) = spawn_mock_http_server(move |_m, _p, _h, _b| {
        (
            302,
            vec![("Location".into(), redir_dest.clone())],
            String::new(),
        )
    });

    // 1. VLM must NOT follow 302 redirect
    let vlm_cfg = VlmRequestConfig {
        protocol: VlmProtocol::Gemini,
        base_url: redir_url.clone(),
        api_key: "super-secret-key".into(),
        model: "gemini-helium".into(),
        max_concurrency: 1,
        timeout_secs: 5,
        max_retries: 0,
    };
    let vlm_res = run_vlm_batch_blocking(
        &vlm_cfg,
        vec![VlmBatchImageRequest {
            request_id: "redir-1".into(),
            prompt: "test".into(),
            image_bytes: sample_png(),
            mime_type: "image/png".into(),
            file_slice: None,
        }],
    )
    .unwrap();
    assert_eq!(vlm_res.len(), 1);
    assert!(!vlm_res[0].ok);
    assert_eq!(vlm_res[0].status_code, Some(302));
    assert_eq!(target_hits.load(Ordering::SeqCst), 0);

    // 2. WebDAV must NOT follow 302 redirect
    let wd_settings = SyncSettings {
        active_provider: SyncProviderKind::WebDav,
        webdav: Some(WebDavSyncSettings {
            url: redir_url.clone(),
            username: "u".into(),
            password: "p".into(),
            remote_dir: "mistake-book".into(),
        }),
        supabase: None,
        last_sync_at: None,
    };
    let wd_test = test_sync_connection_blocking(&wd_settings).unwrap();
    assert!(!wd_test.ok);
    assert_eq!(target_hits.load(Ordering::SeqCst), 0);

    // 3. Supabase must NOT follow 302 redirect
    let sb_settings = SyncSettings {
        active_provider: SyncProviderKind::Supabase,
        webdav: None,
        supabase: Some(SupabaseSyncSettings {
            url: redir_url,
            anon_key: "sb-secret".into(),
            bucket: "mistake-book".into(),
        }),
        last_sync_at: None,
    };
    let sb_test = test_sync_connection_blocking(&sb_settings).unwrap();
    assert!(!sb_test.ok);
    assert_eq!(target_hits.load(Ordering::SeqCst), 0);
}

#[test]
fn security_db_strips_secrets_and_sets_busy_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("mistake_book.db");
    let blob_dir = dir.path().join("blobs");
    let store = MistakeCoreStore::open(
        db_path.to_str().unwrap().to_string(),
        blob_dir.to_str().unwrap().to_string(),
    )
    .unwrap();

    // P2-08: PRAGMA busy_timeout must be 5000ms on the open store connection
    let busy_timeout: i64 = store
        .with_conn(|conn| {
            conn.query_row("PRAGMA busy_timeout", [], |row| row.get(0))
                .map_err(|e| CoreError::Database {
                    message: e.to_string(),
                })
        })
        .unwrap();
    assert_eq!(busy_timeout, 5000);

    // P1-04: save_sync_settings must strip webdav.password & supabase.anon_key from SQLite meta
    store
        .save_sync_settings(SyncSettings {
            active_provider: SyncProviderKind::WebDav,
            webdav: Some(WebDavSyncSettings {
                url: "https://dav.example.com/dav".into(),
                username: "alice".into(),
                password: "plaintext-webdav-password".into(),
                remote_dir: "mb".into(),
            }),
            supabase: Some(SupabaseSyncSettings {
                url: "https://proj.supabase.co".into(),
                anon_key: "plaintext-supabase-anon-key".into(),
                bucket: "mb".into(),
            }),
            last_sync_at: None,
        })
        .unwrap();

    let loaded = store.get_sync_settings().unwrap();
    assert_eq!(loaded.webdav.unwrap().password, "");
    assert_eq!(loaded.supabase.unwrap().anon_key, "");

    let raw_conn = rusqlite::Connection::open(&db_path).unwrap();
    let raw_json: String = raw_conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'sync_config'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!raw_json.contains("plaintext-webdav-password"));
    assert!(!raw_json.contains("plaintext-supabase-anon-key"));
    assert!(raw_json.contains("dav.example.com"));
    assert!(raw_json.contains("proj.supabase.co"));
}

#[test]
fn security_ink_crop_checked_mul_and_dimension_caps() {
    let opts = InkCropOptions::default();
    let rect = PixelRect {
        x: 0,
        y: 0,
        width: 10,
        height: 10,
    };
    let fallback_unit = PixelRect {
        x: 0,
        y: 0,
        width: 1,
        height: 1,
    };

    // Dimensions exceeding MAX_INK_CROP_DIMENSION_PX (16_384) return safe 1x1 rect without panicking
    let r1 = compute_ink_aware_expanded_crop_rect(&[], u32::MAX, u32::MAX, rect, &opts);
    assert_eq!(r1.rect, fallback_unit);

    let r2 = compute_ink_aware_expanded_crop_rect(&[], 20_000, 20_000, rect, &opts);
    assert_eq!(r2.rect, fallback_unit);

    // 16_384 x 16_384 RGBA = 1 GiB > 128 MiB cap returns normalized input rect cleanly
    let r3 = compute_ink_aware_expanded_crop_rect(&[], 16_384, 16_384, rect, &opts);
    assert_eq!(r3.rect, rect);
}

#[test]
fn security_vlm_debug_redaction_model_validation_and_response_caps() {
    // Manual Debug impl redacts api_key
    let cfg = VlmRequestConfig {
        protocol: VlmProtocol::Gemini,
        base_url: "https://generativelanguage.googleapis.com".into(),
        api_key: "AIzaSySecretTokenValue123456".into(),
        model: "gemini-helium".into(),
        max_concurrency: 2,
        timeout_secs: 10,
        max_retries: 0,
    };
    let dbg = format!("{cfg:?}");
    assert!(!dbg.contains("AIzaSySecretTokenValue123456"));
    assert!(dbg.contains("<redacted>"));

    // Repeated sensitive headers/tokens must all be redacted
    let messy = "err x-goog-api-key: foo123 and x-goog-api-key=bar456 apikey=baz789 key=qux000 Bearer tok12345 sk-abcdef123456 AIzaSyABCDEF123456";
    let clean = redact_sensitive_detail(messy);
    for secret in [
        "foo123",
        "bar456",
        "baz789",
        "qux000",
        "tok12345",
        "sk-abcdef123456",
        "AIzaSyABCDEF123456",
    ] {
        assert!(!clean.contains(secret), "secret leaked in: {clean}");
    }

    // Invalid model names must be rejected
    for bad_model in [
        "../evil",
        "gemini?key=x",
        "gemini#frag",
        "a\\b",
        "a//b",
        "/lead",
        "trail/",
        "has space",
    ] {
        assert!(
            validate_vlm_model_name(bad_model).is_err(),
            "expected err for {bad_model}"
        );
        let mut bad_cfg = cfg.clone();
        bad_cfg.model = bad_model.into();
        assert!(matches!(
            run_vlm_batch_blocking(&bad_cfg, vec![]),
            Err(CoreError::Validation { .. })
        ));
    }
    assert!(validate_vlm_model_name("gemini-2.5-flash").is_ok());

    // Oversized VLM response (> MAX_VLM_RESPONSE_BYTES) must fail cleanly
    let oversized_vlm = "x".repeat(MAX_VLM_RESPONSE_BYTES + 128);
    let (vlm_url, _vlm_h) = spawn_mock_http_server(move |_m, _p, _h, _b| {
        (
            200,
            vec![("Content-Type".into(), "application/json".into())],
            oversized_vlm.clone(),
        )
    });
    let big_cfg = VlmRequestConfig {
        base_url: vlm_url,
        ..cfg
    };
    let res = run_vlm_batch_blocking(
        &big_cfg,
        vec![VlmBatchImageRequest {
            request_id: "big-1".into(),
            prompt: "test".into(),
            image_bytes: sample_png(),
            mime_type: "image/png".into(),
            file_slice: None,
        }],
    )
    .unwrap();
    assert_eq!(res.len(), 1);
    assert!(!res[0].ok);
    assert!(
        res[0]
            .error_message
            .as_deref()
            .unwrap_or("")
            .contains("limit")
    );

    // Oversized sync listing response (> MAX_SYNC_LISTING_BYTES) must fail cleanly via Validation
    let oversized_listing = "a".repeat(MAX_SYNC_LISTING_BYTES + 64);
    let (sync_url, _sync_h) = spawn_mock_http_server(move |_m, _p, _h, _b| {
        (
            207,
            vec![("Content-Type".into(), "application/xml".into())],
            oversized_listing.clone(),
        )
    });
    let dir = tempfile::tempdir().unwrap();
    let store = MistakeCoreStore::open(
        dir.path().join("db.sqlite").to_string_lossy().into(),
        dir.path().join("blobs").to_string_lossy().into(),
    )
    .unwrap();
    let wd_big = SyncSettings {
        active_provider: SyncProviderKind::WebDav,
        webdav: Some(WebDavSyncSettings {
            url: sync_url,
            username: "u".into(),
            password: "p".into(),
            remote_dir: "mb".into(),
        }),
        supabase: None,
        last_sync_at: None,
    };
    assert!(matches!(
        run_cloud_sync_blocking(&store, &wd_big),
        Err(CoreError::Validation { .. })
    ));
}

#[test]
fn p2_07_backup_import_failure_leaves_zero_orphan_blobs() {
    let dir = tempfile::tempdir().unwrap();
    let blob_dir = dir.path().join("blobs");
    let store = MistakeCoreStore::open(
        dir.path().join("db.sqlite").to_string_lossy().into(),
        blob_dir.to_string_lossy().into(),
    )
    .unwrap();

    let assert_clean_store = || {
        assert!(store.list_blob_keys().unwrap().is_empty());
        assert!(store.list_questions(true).unwrap().is_empty());
        let entries: Vec<_> = std::fs::read_dir(&blob_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert!(
            entries.is_empty(),
            "expected empty blob_dir after failed import, found: {entries:?}"
        );
    };

    // Case 1: valid blob staged, then another referenced blob is missing
    let missing_zip = dir.path().join("missing_blob.zip");
    {
        let mut q = sample_question("q_missing", "a_valid.png", 10_000, false);
        q.cropped_question_blob_key = Some("b_missing.png".into());
        let manifest = SyncManifest {
            version: 1,
            updated_at: 10_000,
            revision: Some(1),
            questions: vec![q],
            folders: None,
            blob_sha256: None,
        };
        let f = std::fs::File::create(&missing_zip).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file(
            "manifest.json",
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
        )
        .unwrap();
        zw.write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        zw.start_file(
            "blobs/a_valid.png",
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )
        .unwrap();
        zw.write_all(&sample_png()).unwrap();
        zw.finish().unwrap();
    }
    assert!(matches!(
        import_backup_zip(&store, &missing_zip, false),
        Err(CoreError::ZipBackup { .. })
    ));
    assert_clean_store();

    // Case 2: valid blob staged, then second blob fails raster magic check
    let bad_magic_zip = dir.path().join("bad_magic.zip");
    {
        let mut q = sample_question("q_bad_magic", "a_valid.png", 10_001, false);
        q.cropped_question_blob_key = Some("b_svg.png".into());
        let manifest = SyncManifest {
            version: 1,
            updated_at: 10_001,
            revision: Some(2),
            questions: vec![q],
            folders: None,
            blob_sha256: None,
        };
        let f = std::fs::File::create(&bad_magic_zip).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file(
            "manifest.json",
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
        )
        .unwrap();
        zw.write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        zw.start_file(
            "blobs/a_valid.png",
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )
        .unwrap();
        zw.write_all(&sample_png()).unwrap();
        zw.start_file(
            "blobs/b_svg.png",
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )
        .unwrap();
        zw.write_all(b"<svg></svg>").unwrap();
        zw.finish().unwrap();
    }
    assert!(matches!(
        import_backup_zip(&store, &bad_magic_zip, false),
        Err(CoreError::Security { .. })
    ));
    assert_clean_store();

    // Case 3: valid blob staged, then second blob fails SHA-256 verification
    let bad_sha_zip = dir.path().join("bad_sha.zip");
    {
        let mut q = sample_question("q_bad_sha", "a_valid.png", 10_002, false);
        q.cropped_question_blob_key = Some("b_bad_sha.png".into());
        let mut hashes = std::collections::BTreeMap::new();
        hashes.insert("a_valid.png".into(), sha256_hex(&sample_png()));
        hashes.insert("b_bad_sha.png".into(), "0".repeat(64));
        let manifest = SyncManifest {
            version: 1,
            updated_at: 10_002,
            revision: Some(3),
            questions: vec![q],
            folders: None,
            blob_sha256: Some(hashes),
        };
        let f = std::fs::File::create(&bad_sha_zip).unwrap();
        let mut zw = ZipWriter::new(f);
        zw.start_file(
            "manifest.json",
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
        )
        .unwrap();
        zw.write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        zw.start_file(
            "blobs/a_valid.png",
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )
        .unwrap();
        zw.write_all(&sample_png()).unwrap();
        zw.start_file(
            "blobs/b_bad_sha.png",
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )
        .unwrap();
        zw.write_all(&sample_jpeg()).unwrap();
        zw.finish().unwrap();
    }
    assert!(matches!(
        import_backup_zip(&store, &bad_sha_zip, false),
        Err(CoreError::Validation { .. })
    ));
    assert_clean_store();
}

#[test]
fn p3_02_bmp_validation_requires_valid_dib_header_size() {
    for dib_size in [12u32, 40, 52, 56, 108, 124] {
        let mut bmp = vec![0u8; 26];
        bmp[0..2].copy_from_slice(b"BM");
        bmp[14..18].copy_from_slice(&dib_size.to_le_bytes());
        let res = validate_raster_image_bytes(&bmp);
        assert!(res.valid, "expected valid BMP for DIB size {dib_size}");
        assert_eq!(res.mime_type.as_deref(), Some("image/bmp"));
    }

    // Truncated headers (<14B and <18B) must be rejected
    assert!(!validate_raster_image_bytes(b"BM").valid);
    assert!(!validate_raster_image_bytes(b"BM\x36\x00\x00\x00").valid);
    assert!(!validate_raster_image_bytes(b"BM\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00").valid);
    let mut bmp17 = vec![0u8; 17];
    bmp17[0..2].copy_from_slice(b"BM");
    bmp17[14..17].copy_from_slice(&[40, 0, 0]);
    assert!(!validate_raster_image_bytes(&bmp17).valid);

    // Invalid DIB header sizes must be rejected
    for bad_dib in [0u32, 11, 16, 41, 64, 99, u32::MAX] {
        let mut bmp = vec![0u8; 18];
        bmp[0..2].copy_from_slice(b"BM");
        bmp[14..18].copy_from_slice(&bad_dib.to_le_bytes());
        assert!(
            !validate_raster_image_bytes(&bmp).valid,
            "expected invalid BMP for DIB size {bad_dib}"
        );
    }
}

#[cfg(unix)]
#[test]
fn p3_03_read_blob_rejects_unix_symlinks_with_security_error() {
    use std::os::unix::fs::symlink;

    let dir = tempfile::tempdir().unwrap();
    let blob_dir = dir.path().join("blobs");
    let store = MistakeCoreStore::open(
        dir.path().join("db.sqlite").to_string_lossy().into(),
        blob_dir.to_string_lossy().into(),
    )
    .unwrap();

    // Symlink pointing outside blob_dir
    let outside_secret = dir.path().join("secret.png");
    std::fs::write(&outside_secret, sample_png()).unwrap();
    symlink(&outside_secret, blob_dir.join("escape_link.png")).unwrap();
    assert!(matches!(
        store.read_blob("escape_link.png".into()),
        Err(CoreError::Security { .. })
    ));

    // Symlink pointing inside blob_dir (still a symlink, must be rejected by O_NOFOLLOW/symlink check)
    store
        .save_blob("real.png".into(), sample_png(), None)
        .unwrap();
    symlink(blob_dir.join("real.png"), blob_dir.join("intra_link.png")).unwrap();
    assert!(matches!(
        store.read_blob("intra_link.png".into()),
        Err(CoreError::Security { .. })
    ));

    // Dangling symlink must also be rejected via O_NOFOLLOW -> ELOOP -> CoreError::Security
    symlink(
        dir.path().join("does_not_exist.png"),
        blob_dir.join("dangling_link.png"),
    )
    .unwrap();
    assert!(matches!(
        store.read_blob("dangling_link.png".into()),
        Err(CoreError::Security { .. })
    ));

    // Regular missing blob returns Ok(None)
    assert!(
        store
            .read_blob("missing_regular.png".into())
            .unwrap()
            .is_none()
    );
}
