use idevice::IdeviceService;
use idevice::afc::AfcClient;
use idevice::installation_proxy::InstallationProxyClient;
use idevice::lockdown::LockdownClient;
use idevice::misagent::MisagentClient;
use idevice::pairing_file::PairingFile;
use idevice::provider::TcpProvider;
use serde::Serialize;
use std::net::IpAddr;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

pub const DEFAULT_LOOPBACK_IP: &str = "10.7.0.1";
const LOOPBACK_PROBE_TIMEOUT: Duration = Duration::from_secs(6);
const SERVICE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const LOCKDOWN_RPC_TIMEOUT: Duration = Duration::from_secs(15);
const LOOPBACK_STALL_TIMEOUT: Duration = Duration::from_secs(90);
const LOOPBACK_MIN_TOTAL_TIMEOUT_SECS: u64 = 180;
const LOOPBACK_MAX_TOTAL_TIMEOUT_SECS: u64 = 900;
const MAX_PAIRING_FILE_BYTES: u64 = 256 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackCheckResult {
    pub pairing_present: bool,
    pub pairing_valid: bool,
    pub loopback_ip: String,
    pub loopback_reachable: bool,
    pub lockdown_session_ok: bool,
    pub misagent_reachable: bool,
    pub installation_proxy_reachable: bool,
    pub device_udid: Option<String>,
    pub device_name: Option<String>,
    pub ios_version: Option<String>,
    pub message: String,
}

fn is_allowed_loopback_addr(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            (a == 10 && b == 7 && c == 0) || v4.is_loopback()
        }
        IpAddr::V6(v6) => v6.is_loopback(),
    }
}

pub fn parse_loopback_ip(raw: Option<&str>) -> Result<IpAddr, String> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty());
    let ip_str = trimmed.unwrap_or(DEFAULT_LOOPBACK_IP);
    let ip = ip_str
        .parse::<IpAddr>()
        .map_err(|_| format!("回环 IP 地址无效：{ip_str}（推荐使用 10.7.0.1）"))?;
    if !is_allowed_loopback_addr(ip) {
        return Err(format!(
            "为防止配对凭证泄露，回环 IP 仅允许 10.7.0.0/24 或本机回环地址（已拒绝 {ip}）。"
        ));
    }
    Ok(ip)
}

pub fn load_pairing_file(pairing_path: &Path) -> Result<PairingFile, String> {
    if !pairing_path.is_file() {
        return Err("尚未导入设备配对文件（Pairing File）。请用电脑端安装助手首次安装自动写入，或在高级设置中手动导入。".into());
    }
    let meta = std::fs::metadata(pairing_path)
        .map_err(|e| format!("无法读取设备配对文件元数据：{e}"))?;
    if meta.len() == 0 {
        return Err("设备配对文件为空，请重新导入。".into());
    }
    if meta.len() > MAX_PAIRING_FILE_BYTES {
        return Err("设备配对文件体积超过 256 KB 安全上限，已拒绝读取。".into());
    }
    let bytes = Zeroizing::new(
        std::fs::read(pairing_path).map_err(|e| format!("无法读取设备配对文件：{e}"))?,
    );
    if bytes.is_empty() {
        return Err("设备配对文件为空，请重新导入。".into());
    }
    if (bytes.len() as u64) > MAX_PAIRING_FILE_BYTES {
        return Err("设备配对文件体积超过 256 KB 安全上限，已拒绝读取。".into());
    }
    PairingFile::from_bytes(&bytes).map_err(|e| {
        format!("设备配对文件格式无效或已损坏（请使用最新配对文件重新导入）：{e}")
    })
}

pub fn make_loopback_provider(pairing_file: PairingFile, loopback_ip: IpAddr) -> TcpProvider {
    TcpProvider {
        addr: loopback_ip,
        scope_id: None,
        pairing_file,
        label: "mistakebook-ios-signer".to_string(),
    }
}

/// 探测设备 Pairing File 有效性以及 10.7.0.1 回环通道与本机 lockdownd / misagent / installation_proxy 连通状态。
pub async fn check_loopback_and_pairing(
    pairing_path: &Path,
    loopback_ip_raw: Option<&str>,
) -> LoopbackCheckResult {
    let ip = match parse_loopback_ip(loopback_ip_raw) {
        Ok(addr) => addr,
        Err(msg) => {
            return LoopbackCheckResult {
                pairing_present: pairing_path.is_file(),
                pairing_valid: false,
                loopback_ip: loopback_ip_raw
                    .unwrap_or(DEFAULT_LOOPBACK_IP)
                    .to_string(),
                loopback_reachable: false,
                lockdown_session_ok: false,
                misagent_reachable: false,
                installation_proxy_reachable: false,
                device_udid: None,
                device_name: None,
                ios_version: None,
                message: msg,
            };
        }
    };

    let loopback_ip_str = ip.to_string();
    if !pairing_path.is_file() {
        return LoopbackCheckResult {
            pairing_present: false,
            pairing_valid: false,
            loopback_ip: loopback_ip_str,
            loopback_reachable: false,
            lockdown_session_ok: false,
            misagent_reachable: false,
            installation_proxy_reachable: false,
            device_udid: None,
            device_name: None,
            ios_version: None,
            message: "尚未检测到设备配对文件（Pairing File）。请先通过桌面安装助手安装或手动导入配对文件。".into(),
        };
    }

    let pairing = match load_pairing_file(pairing_path) {
        Ok(p) => p,
        Err(msg) => {
            return LoopbackCheckResult {
                pairing_present: true,
                pairing_valid: false,
                loopback_ip: loopback_ip_str,
                loopback_reachable: false,
                lockdown_session_ok: false,
                misagent_reachable: false,
                installation_proxy_reachable: false,
                device_udid: None,
                device_name: None,
                ios_version: None,
                message: msg,
            };
        }
    };

    let mut device_udid = pairing.udid.clone();
    let provider = make_loopback_provider(pairing.clone(), ip);

    // 1. 连接 lockdownd (TCP 62078) 并开启 TLS 会话
    let lockdown_connect = tokio::time::timeout(
        LOOPBACK_PROBE_TIMEOUT,
        LockdownClient::connect(&provider),
    )
    .await;

    let mut lockdown = match lockdown_connect {
        Ok(Ok(lc)) => lc,
        Ok(Err(e)) => {
            return LoopbackCheckResult {
                pairing_present: true,
                pairing_valid: true,
                loopback_ip: loopback_ip_str,
                loopback_reachable: false,
                lockdown_session_ok: false,
                misagent_reachable: false,
                installation_proxy_reachable: false,
                device_udid,
                device_name: None,
                ios_version: None,
                message: format!(
                    "配对文件有效，但无法连接本机回环 {}（请先开启 LocalDevVPN / Karing / Shadowrocket 本机回环规则）：{}",
                    ip, e
                ),
            };
        }
        Err(_) => {
            return LoopbackCheckResult {
                pairing_present: true,
                pairing_valid: true,
                loopback_ip: loopback_ip_str,
                loopback_reachable: false,
                lockdown_session_ok: false,
                misagent_reachable: false,
                installation_proxy_reachable: false,
                device_udid,
                device_name: None,
                ios_version: None,
                message: format!(
                    "连接本机回环 {} 超时，请确认已开启 LocalDevVPN（或 Karing / Shadowrocket 的 10.7.0.1 回环路由）并保持 Wi-Fi 连接。",
                    ip
                ),
            };
        }
    };

    let session_res = tokio::time::timeout(
        LOOPBACK_PROBE_TIMEOUT,
        lockdown.start_session(&pairing),
    )
    .await;

    match session_res {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => {
            return LoopbackCheckResult {
                pairing_present: true,
                pairing_valid: true,
                loopback_ip: loopback_ip_str,
                loopback_reachable: true,
                lockdown_session_ok: false,
                misagent_reachable: false,
                installation_proxy_reachable: false,
                device_udid,
                device_name: None,
                ios_version: None,
                message: format!(
                    "已连上回环通道，但配对文件与当前设备不匹配或已失效（请重新通过电脑配对并导入）：{}",
                    e
                ),
            };
        }
        Err(_) => {
            return LoopbackCheckResult {
                pairing_present: true,
                pairing_valid: true,
                loopback_ip: loopback_ip_str,
                loopback_reachable: true,
                lockdown_session_ok: false,
                misagent_reachable: false,
                installation_proxy_reachable: false,
                device_udid,
                device_name: None,
                ios_version: None,
                message: "与本机 lockdownd 建立加密会话超时，请确认设备已解锁后重试。".into(),
            };
        }
    }

    let device_name = tokio::time::timeout(
        LOCKDOWN_RPC_TIMEOUT,
        lockdown.get_value(Some("DeviceName"), None),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .and_then(|v| v.as_string().map(str::to_string));
    let ios_version = tokio::time::timeout(
        LOCKDOWN_RPC_TIMEOUT,
        lockdown.get_value(Some("ProductVersion"), None),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .and_then(|v| v.as_string().map(str::to_string));
    if device_udid.is_none() {
        device_udid = tokio::time::timeout(
            LOCKDOWN_RPC_TIMEOUT,
            lockdown.get_value(Some("UniqueDeviceID"), None),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .and_then(|v| v.as_string().map(str::to_string));
    }
    drop(lockdown);

    // 2. 探测 misagent（描述文件服务）与 installation_proxy（本机安装代理）
    let misagent_reachable = matches!(
        tokio::time::timeout(SERVICE_PROBE_TIMEOUT, MisagentClient::connect(&provider)).await,
        Ok(Ok(_))
    );
    let installation_proxy_reachable = matches!(
        tokio::time::timeout(
            SERVICE_PROBE_TIMEOUT,
            InstallationProxyClient::connect(&provider),
        )
        .await,
        Ok(Ok(_))
    );

    let message = if installation_proxy_reachable && misagent_reachable {
        format!("本机回环通道（{}）与配对凭证正常，可直接端内安装与续签。", ip)
    } else if installation_proxy_reachable {
        format!("本机回环安装通道（{}）已就绪。", ip)
    } else {
        format!(
            "已通过 {} 连上 lockdownd，但本机安装代理暂不可达，请确认设备处于解锁状态且 VPN 回环稳定。",
            ip
        )
    };

    LoopbackCheckResult {
        pairing_present: true,
        pairing_valid: true,
        loopback_ip: loopback_ip_str,
        loopback_reachable: true,
        lockdown_session_ok: true,
        misagent_reachable,
        installation_proxy_reachable,
        device_udid,
        device_name,
        ios_version,
        message,
    }
}

/// 尝试从 PairingFile 或本机回环 lockdownd 解析设备 UDID 与名称。
/// 优先使用 PairingFile 内嵌 UDID（允许无 VPN 时提前完成离线签名准备），若缺失则尝试通过 10.7.0.1 获取。
pub async fn resolve_device_identity(
    pairing_path: &Path,
    loopback_ip_raw: Option<&str>,
) -> Result<(String, String), String> {
    let pairing = load_pairing_file(pairing_path)?;
    let ip = parse_loopback_ip(loopback_ip_raw)?;

    // 如果可连通 10.7.0.1，优先获取真实设备名和 UDID
    let provider = make_loopback_provider(pairing.clone(), ip);
    if let Ok(Ok(mut lc)) =
        tokio::time::timeout(Duration::from_secs(3), LockdownClient::connect(&provider)).await
    {
        if tokio::time::timeout(Duration::from_secs(3), lc.start_session(&pairing))
            .await
            .is_ok_and(|r| r.is_ok())
        {
            let udid = tokio::time::timeout(
                LOCKDOWN_RPC_TIMEOUT,
                lc.get_value(Some("UniqueDeviceID"), None),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .and_then(|v| v.as_string().map(str::to_string))
            .or_else(|| pairing.udid.clone());
            let name = tokio::time::timeout(
                LOCKDOWN_RPC_TIMEOUT,
                lc.get_value(Some("DeviceName"), None),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .and_then(|v| v.as_string().map(str::to_string))
            .unwrap_or_else(|| "MistakeBook iPhone".to_string());
            if let Some(udid) = udid.filter(|s| !s.trim().is_empty()) {
                return Ok((udid, name));
            }
        }
    }

    if let Some(udid) = pairing.udid.filter(|s| !s.trim().is_empty()) {
        return Ok((udid, "MistakeBook iPhone".to_string()));
    }

    Err(format!(
        "配对文件未包含 UDID 且无法通过本机回环 {} 读取设备信息。请先开启 LocalDevVPN / Karing 回环通道，或使用最新版桌面安装助手重新写入配对文件。",
        ip
    ))
}

fn dir_size_bytes(path: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    for entry in entries.filter_map(Result::ok) {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            total = total.saturating_add(dir_size_bytes(&entry.path()));
        } else if let Ok(meta) = entry.metadata() {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

fn compute_dynamic_install_timeout(bundle_bytes: u64) -> Duration {
    let mb = bundle_bytes / (1024 * 1024);
    let secs = LOOPBACK_MIN_TOTAL_TIMEOUT_SECS
        .saturating_add(mb.saturating_mul(2))
        .clamp(LOOPBACK_MIN_TOTAL_TIMEOUT_SECS, LOOPBACK_MAX_TOTAL_TIMEOUT_SECS);
    Duration::from_secs(secs)
}

async fn cleanup_public_staging_best_effort(provider: &TcpProvider, signed_app_dir: &Path) {
    let app_name = signed_app_dir
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty());
    let Ok(Ok(mut afc)) =
        tokio::time::timeout(SERVICE_PROBE_TIMEOUT, AfcClient::connect(provider)).await
    else {
        return;
    };
    if let Some(name) = app_name {
        let target = format!("/PublicStaging/{name}");
        let _ = tokio::time::timeout(SERVICE_PROBE_TIMEOUT, afc.remove_all(&target)).await;
    }
    // 清理可能由 isideload 创建的同名残留目录
    if let Ok(Ok(entries)) =
        tokio::time::timeout(SERVICE_PROBE_TIMEOUT, afc.list_dir("/PublicStaging")).await
    {
        for entry in entries {
            if entry == "." || entry == ".." {
                continue;
            }
            if app_name.is_some_and(|n| entry == n) || entry.ends_with(".app") {
                let target = format!("/PublicStaging/{entry}");
                let _ = tokio::time::timeout(SERVICE_PROBE_TIMEOUT, afc.remove_all(&target)).await;
            }
        }
    }
}

/// 将已离线签名完成的 `.app` 目录通过 10.7.0.1 回环通道（misagent + AFC + installation_proxy）覆盖安装到本机。
pub async fn install_signed_bundle_over_loopback<F>(
    pairing_path: &Path,
    loopback_ip_raw: Option<&str>,
    signed_app_dir: &Path,
    progress_cb: F,
) -> Result<(), String>
where
    F: Fn(&str, &str, u32) + Send + Sync + 'static,
{
    let pairing = load_pairing_file(pairing_path)?;
    let ip = parse_loopback_ip(loopback_ip_raw)?;
    let provider = make_loopback_provider(pairing, ip);

    let app_dir_for_size = signed_app_dir.to_path_buf();
    let bundle_bytes = tokio::task::spawn_blocking(move || dir_size_bytes(&app_dir_for_size))
        .await
        .unwrap_or(0);
    let total_timeout = compute_dynamic_install_timeout(bundle_bytes);

    progress_cb("connect", "正在连接本机回环安装通道…", 5);

    // 最佳努力预先通过 misagent 安装 embedded.mobileprovision，确保描述文件在安装前已同步
    let embedded_profile_path = signed_app_dir.join("embedded.mobileprovision");
    if embedded_profile_path.is_file() {
        if let Ok(profile_bytes) = std::fs::read(&embedded_profile_path) {
            if let Ok(Ok(mut misagent)) =
                tokio::time::timeout(SERVICE_PROBE_TIMEOUT, MisagentClient::connect(&provider))
                    .await
            {
                let _ = tokio::time::timeout(SERVICE_PROBE_TIMEOUT, misagent.install(profile_bytes))
                    .await;
            }
        }
    }

    progress_cb("upload", "正在通过本机回环推送已签名安装包…", 12);

    let progress_cb = Arc::new(progress_cb);
    let cb_clone = progress_cb.clone();
    let last_progress = Arc::new(Mutex::new(Instant::now()));
    let last_progress_cb = last_progress.clone();

    let install_fut = isideload::sideload::install::install_app(
        &provider,
        signed_app_dir,
        move |pct| {
            if let Ok(mut ts) = last_progress_cb.lock() {
                *ts = Instant::now();
            }
            let clamped = (pct as u32).min(100);
            let mapped = 12 + (clamped.saturating_mul(86) / 100);
            let (stage, msg) = if clamped < 70 {
                ("upload", format!("正在写入本机暂存区… ({mapped}%)"))
            } else {
                ("install", format!("正在覆盖安装并刷新签名… ({mapped}%)"))
            };
            cb_clone(stage, &msg, mapped);
        },
    );

    enum InstallWaitOutcome<E> {
        Finished(Result<(), E>),
        Stalled,
        TotalTimeout,
    }

    let outcome = tokio::select! {
        res = install_fut => InstallWaitOutcome::Finished(res),
        _ = tokio::time::sleep(total_timeout) => InstallWaitOutcome::TotalTimeout,
        _ = async {
            let mut ticker = tokio::time::interval(Duration::from_secs(5));
            loop {
                ticker.tick().await;
                let elapsed = last_progress
                    .lock()
                    .map(|ts| ts.elapsed())
                    .unwrap_or(Duration::ZERO);
                if elapsed >= LOOPBACK_STALL_TIMEOUT {
                    break;
                }
            }
        } => InstallWaitOutcome::Stalled,
    };

    match outcome {
        InstallWaitOutcome::Finished(Ok(())) => {
            progress_cb("done", "安装完成，应用将自动重新载入。", 100);
            Ok(())
        }
        InstallWaitOutcome::Finished(Err(e)) => {
            cleanup_public_staging_best_effort(&provider, signed_app_dir).await;
            let raw = e.to_string();
            let lower = raw.to_ascii_lowercase();
            if lower.contains("connection refused")
                || lower.contains("timed out")
                || lower.contains("network is unreachable")
                || lower.contains("host is unreachable")
            {
                Err(format!(
                    "无法连接本机回环 {}，请先开启 LocalDevVPN（或 Karing / Shadowrocket 回环规则）后再点击安装。（详情：{raw}）",
                    ip
                ))
            } else {
                Err(format!("本机覆盖安装失败：{raw}"))
            }
        }
        InstallWaitOutcome::Stalled => {
            cleanup_public_staging_best_effort(&provider, signed_app_dir).await;
            Err("本机安装超过 90 秒无进度响应，请确认回环 VPN 保持开启且屏幕未锁定后重试。".into())
        }
        InstallWaitOutcome::TotalTimeout => {
            cleanup_public_staging_best_effort(&provider, signed_app_dir).await;
            Err(format!(
                "本机安装总耗时超过 {} 秒上限，请确认回环 VPN 保持开启且屏幕未锁定后重试。",
                total_timeout.as_secs()
            ))
        }
    }
}
