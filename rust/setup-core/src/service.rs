use crate::backup::{self, AutoBackupPullResult, LocalBackupEntry, PushRestoreResult};
use crate::health::{self, WindowsDriverHealth};
use crate::pairing;
use crate::redaction::{humanize_sideload_error, redact_sensitive_text};
use crate::release::{
    self, DesktopSelfUpdateInfo, DesktopUpdateDownloadResult, DualUpdateCheckResult, ReleaseInfo,
};
use crate::state::{
    ActiveOperation, AppSettings, AppState, AuthSession, BUNDLE_ID, DEFAULT_ANISETTE_NODES,
    DEFAULT_ANISETTE_V3_URL, DeviceRecord, ExpiryReminder, FREE_CERT_VALID_DAYS, GITHUB_REPO,
    KEYRING_SERVICE, PAID_CERT_VALID_DAYS, atomic_write_private, compute_expiry_reminders,
    data_dir, load_records, load_settings, now_unix, put_record, remove_record, save_settings,
    update_record_pairing,
};
use idevice::amfi::AmfiClient;
use idevice::lockdown::LockdownClient;
use idevice::provider::IdeviceProvider;
use idevice::usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection, UsbmuxdDevice};
use idevice::{IdeviceError, IdeviceService};
use isideload::{
    anisette::remote_v3::{ANISETTE_STATE_KEY, RemoteV3AnisetteProvider},
    auth::apple_account::{
        AppleAccount, TrustedNumber, TwoFactorCallbackParams, TwoFactorCallbackResponse,
    },
    dev::{
        certificates::DevelopmentCertificate, developer_session::DeveloperSession, teams::TeamsApi,
    },
    sideload::{
        SideloaderBuilder, TeamSelection,
        builder::{ExtensionsBehavior, ExtensionsBehaviorSelection, MaxCertsBehavior},
    },
    util::{
        callbacks::{ExtensionsBehaviorCallbackBox, MaxCertsCallbackBox},
        keyring_storage::KeyringStorage,
        storage::SideloadingStorage,
    },
};
use rootcause::prelude::report;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tokio::sync::{OwnedMutexGuard, oneshot};
use zeroize::Zeroizing;

const MAX_LOCAL_IPA_BYTES: u64 = 512 * 1024 * 1024;
const TWOFA_TIMEOUT_SECS: u64 = 300;
const CERT_PROMPT_TIMEOUT_SECS: u64 = 180;
const INSTALL_TIMEOUT_SECS: u64 = 600;
const ANISETTE_PROBE_TIMEOUT_SECS: u64 = 8;
const PAIRING_CLIPBOARD_CLEAR_SECS: u64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiError {
    pub kind: String,
    pub message: String,
}

impl ApiError {
    pub fn msg(message: impl Into<String>) -> Self {
        Self {
            kind: "message".to_string(),
            message: message.into(),
        }
    }

    pub fn usbmuxd(message: impl Into<String>) -> Self {
        Self {
            kind: "usbmuxd".to_string(),
            message: message.into(),
        }
    }
}

pub type SvcResult<T> = Result<T, ApiError>;

struct ActiveOperationGuard {
    state: Arc<AppState>,
    expected: ActiveOperation,
}

impl ActiveOperationGuard {
    fn try_acquire(state: Arc<AppState>, op: ActiveOperation) -> Result<Self, ActiveOperation> {
        let mut guard = state.active_op.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(current) = *guard {
            return Err(current);
        }
        *guard = Some(op);
        drop(guard);
        Ok(Self {
            state,
            expected: op,
        })
    }
}

impl Drop for ActiveOperationGuard {
    fn drop(&mut self) {
        let mut guard = self
            .state
            .active_op
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if *guard == Some(self.expected) {
            *guard = None;
        }
    }
}

fn op_busy_error(current: ActiveOperation) -> ApiError {
    match current {
        ActiveOperation::SigningIn => {
            ApiError::msg("正在登录 Apple 账户中，请先完成或取消当前验证弹窗后再试。")
        }
        ActiveOperation::Installing => {
            ApiError::msg("已有安装或续签任务正在进行，请等待完成后再试。")
        }
        ActiveOperation::SigningOut => ApiError::msg("正在切换账户中，请稍后再试。"),
        ActiveOperation::Pairing => ApiError::msg("正在执行设备配对或凭证操作，请等待完成后再试。"),
    }
}

fn validate_local_ipa(path: &Path) -> Result<(), String> {
    let ext_ok = path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("ipa"));
    if !ext_ok {
        return Err("仅支持选择 .ipa 格式的 iOS 安装包文件。".into());
    }
    let meta =
        std::fs::metadata(path).map_err(|_| format!("找不到本地 IPA 文件：{}", path.display()))?;
    if !meta.is_file() {
        return Err("所选路径不是普通文件，请重新选择 .ipa 文件。".into());
    }
    let len = meta.len();
    if len == 0 {
        return Err("所选 .ipa 文件为空，请重新下载后选择。".into());
    }
    if len > MAX_LOCAL_IPA_BYTES {
        return Err("所选 .ipa 文件体积超过 512 MB 安全上限，请确认选择了正确的安装包。".into());
    }
    let mut file = std::fs::File::open(path).map_err(|e| format!("无法读取本地 IPA：{e}"))?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic)
        .map_err(|_| "本地 IPA 文件损坏或过小。".to_string())?;
    if magic != [0x50, 0x4B, 0x03, 0x04] {
        return Err("所选文件不是有效的 IPA/ZIP 压缩包（文件头校验失败）。".into());
    }
    Ok(())
}

async fn select_healthy_anisette(configured: &str) -> String {
    let mut candidates = Vec::new();
    let trimmed = configured.trim().trim_end_matches('/');
    if !trimmed.is_empty() {
        candidates.push(trimmed.to_string());
    }
    for &node in DEFAULT_ANISETTE_NODES {
        let norm = node.trim_end_matches('/');
        if !candidates.iter().any(|c| c.eq_ignore_ascii_case(norm)) {
            candidates.push(norm.to_string());
        }
    }

    let client = match reqwest::Client::builder()
        .user_agent(concat!("MistakeBookSetup/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(ANISETTE_PROBE_TIMEOUT_SECS))
        .timeout(Duration::from_secs(ANISETTE_PROBE_TIMEOUT_SECS))
        .build()
    {
        Ok(c) => c,
        Err(_) => {
            return candidates
                .into_iter()
                .next()
                .unwrap_or_else(|| DEFAULT_ANISETTE_V3_URL.to_string());
        }
    };

    for (idx, url) in candidates.iter().enumerate() {
        if let Ok(resp) = client.get(url).send().await
            && (resp.status().is_success() || resp.status().as_u16() == 405)
        {
            if idx > 0 {
                log::warn!("Primary Anisette node unavailable; falling back to {}", url);
            }
            return url.clone();
        }
    }

    candidates
        .into_iter()
        .next()
        .unwrap_or_else(|| DEFAULT_ANISETTE_V3_URL.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppInfo {
    pub version: String,
    pub os: String,
    pub arch: String,
    pub data_dir: String,
    pub backup_dir: String,
    pub repo: String,
    pub bundle_id: String,
    pub default_anisette_url: String,
}

pub fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        data_dir: data_dir().to_string_lossy().to_string(),
        backup_dir: backup::backup_root_dir().to_string_lossy().to_string(),
        repo: GITHUB_REPO.to_string(),
        bundle_id: BUNDLE_ID.to_string(),
        default_anisette_url: DEFAULT_ANISETTE_V3_URL.to_string(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PhoneView {
    pub udid: String,
    pub name: String,
    pub ios: String,
    pub connection: String,
    pub has_usb: bool,
    pub has_wifi: bool,
    pub supports_wireless_renew: bool,
    pub paired: bool,
    pub locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hours_remaining: Option<i64>,
    #[serde(default)]
    pub needs_renewal_reminder: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_backup_at: Option<i64>,
}

fn usbmuxd_missing_msg() -> String {
    if cfg!(target_os = "windows") {
        "未检测到 Apple 设备驱动服务。请从 Microsoft Store 安装「Apple 设备」(Apple Devices) 或苹果官方 iTunes（两者二选一，请勿同时混装以免驱动冲突），安装后重新插拔 iPhone。".into()
    } else if cfg!(target_os = "macos") {
        "无法连接 macOS 的 usbmuxd 服务。请使用支持数据传输的 USB 线连接 iPhone 并解锁屏幕。".into()
    } else {
        "无法连接 usbmuxd 服务。请先启动 usbmuxd 后重试。".into()
    }
}

fn connection_priority(conn: &Connection, prefer_wireless: bool) -> u8 {
    match (conn, prefer_wireless) {
        (Connection::Network(_), true) => 0,
        (Connection::Usb, true) => 1,
        (Connection::Unknown(_), true) => 2,
        (Connection::Usb, false) => 0,
        (Connection::Unknown(_), false) => 1,
        (Connection::Network(_), false) => 2,
    }
}

fn select_preferred_device(
    mut devs: Vec<UsbmuxdDevice>,
    udid: Option<&str>,
    prefer_wireless: bool,
) -> Option<UsbmuxdDevice> {
    devs.sort_by_key(|d| connection_priority(&d.connection_type, prefer_wireless));
    match udid {
        Some(target) => devs.into_iter().find(|d| d.udid == target),
        None => devs.into_iter().next(),
    }
}

/// Enumerates BOTH USB and Network/Wi-Fi paired iPhones via `usbmuxd`, merging duplicate
/// UDIDs while preserving `has_usb` / `has_wifi` capabilities and expiry reminder state.
pub async fn list_phones() -> SvcResult<Vec<PhoneView>> {
    let mut mux = UsbmuxdConnection::default()
        .await
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?;
    let mut devs = mux
        .get_devices()
        .await
        .map_err(|e| ApiError::msg(format!("读取设备列表失败：{e}")))?;

    let mut transports: HashMap<String, (bool, bool)> = HashMap::new();
    for dev in &devs {
        let entry = transports.entry(dev.udid.clone()).or_insert((false, false));
        match dev.connection_type {
            Connection::Network(_) => entry.1 = true,
            Connection::Usb | Connection::Unknown(_) => entry.0 = true,
        }
    }

    devs.sort_by_key(|d| connection_priority(&d.connection_type, false));
    let records = load_records();
    let now = now_unix();
    let reminders: HashMap<String, ExpiryReminder> = compute_expiry_reminders(&records, now)
        .into_iter()
        .map(|r| (r.udid.clone(), r))
        .collect();
    let record_map: HashMap<String, DeviceRecord> =
        records.into_iter().map(|r| (r.udid.clone(), r)).collect();

    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for dev in devs {
        if !seen.insert(dev.udid.clone()) {
            continue;
        }
        let (has_usb, has_wifi) = transports.get(&dev.udid).copied().unwrap_or((true, false));
        let connection = match (has_usb, has_wifi) {
            (true, true) => "USB+Wi-Fi".to_string(),
            (true, false) => "USB".to_string(),
            (false, true) => "Wi-Fi".to_string(),
            (false, false) => "USB".to_string(),
        };
        let provider = dev.to_provider(
            UsbmuxdAddr::from_env_var().unwrap_or_default(),
            "mistakebook-setup",
        );
        let mut name = dev.udid.chars().take(12).collect::<String>();
        let mut ios = String::new();
        let mut paired = false;
        let mut locked = false;

        match LockdownClient::connect(&provider).await {
            Ok(mut lockdown) => {
                if let Ok(pairing) = provider.get_pairing_file().await {
                    match lockdown.start_session(&pairing).await {
                        Ok(_) => paired = true,
                        Err(IdeviceError::PasswordProtected) => locked = true,
                        Err(_) => {}
                    }
                }
                if let Ok(val) = lockdown.get_value(Some("DeviceName"), None).await
                    && let Some(s) = val.as_string()
                {
                    name = s.to_string();
                }
                if let Ok(val) = lockdown.get_value(Some("ProductVersion"), None).await
                    && let Some(s) = val.as_string()
                {
                    ios = s.to_string();
                }
            }
            Err(IdeviceError::PasswordProtected) => locked = true,
            Err(_) => {}
        }

        let rem = reminders.get(&dev.udid);
        let rec = record_map.get(&dev.udid);
        out.push(PhoneView {
            udid: dev.udid.clone(),
            name,
            ios,
            connection,
            has_usb,
            has_wifi,
            supports_wireless_renew: paired
                && (has_wifi || rec.is_some_and(|r| r.pairing_injected)),
            paired,
            locked,
            expires_at: rem.map(|r| r.expires_at),
            hours_remaining: rem.map(|r| r.hours_remaining),
            needs_renewal_reminder: rem.is_some_and(|r| r.due_soon),
            last_backup_at: rec.and_then(|r| r.last_backup_at),
        });
    }
    Ok(out)
}

pub async fn pair_phone(state: Arc<AppState>, udid: String) -> SvcResult<()> {
    let _op_guard = ActiveOperationGuard::try_acquire(state, ActiveOperation::Pairing)
        .map_err(op_busy_error)?;
    let mut mux = UsbmuxdConnection::default()
        .await
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?;
    let devs = mux
        .get_devices()
        .await
        .map_err(|e| ApiError::msg(format!("读取设备列表失败：{e}")))?;
    let dev = select_preferred_device(devs, Some(&udid), false)
        .ok_or_else(|| ApiError::msg("未找到选中的 iPhone，请检查数据线连接。"))?;
    let buid = mux
        .get_buid()
        .await
        .map_err(|e| ApiError::msg(format!("读取本机配对标识失败：{e}")))?;

    let provider = dev.to_provider(
        UsbmuxdAddr::from_env_var().unwrap_or_default(),
        "mistakebook-setup",
    );
    let mut lockdown = LockdownClient::connect(&provider)
        .await
        .map_err(|e| ApiError::msg(format!("无法连接 iPhone 配对服务：{e}")))?;

    let host_id = uuid::Uuid::new_v4().to_string().to_uppercase();
    let pairing = tokio::time::timeout(
        Duration::from_secs(90),
        lockdown.pair(host_id, buid, Some("MistakeBook Setup")),
    )
    .await
    .map_err(|_| ApiError::msg("等待手机点击「信任」超时，请解锁 iPhone 后重试。"))?
    .map_err(|e| match e {
        IdeviceError::PasswordProtected => {
            ApiError::msg("iPhone 当前处于锁屏状态，请先解锁屏幕后再点击「配对并信任此电脑」。")
        }
        IdeviceError::UserDeniedPairing => ApiError::msg(
            "你在手机上拒绝了信任请求，请重新点击「配对并信任此电脑」并在手机上选择「信任」。",
        ),
        other => ApiError::msg(format!("配对失败：{other}")),
    })?;

    let bytes = pairing
        .serialize()
        .map_err(|e| ApiError::msg(format!("序列化配对记录失败：{e}")))?;
    mux.save_pair_record(&dev.udid, bytes)
        .await
        .map_err(|e| ApiError::msg(format!("保存配对记录失败：{e}")))?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountView {
    pub signed_in: bool,
    pub apple_id: Option<String>,
}

pub async fn account_status(state: Arc<AppState>) -> AccountView {
    let apple_id = state.signed_in_apple_id.read().await.clone();
    AccountView {
        signed_in: apple_id.is_some(),
        apple_id,
    }
}

#[derive(Serialize, Clone)]
struct TwoFactorEvent {
    nonce: u64,
    sms: bool,
    unknown: bool,
    hint: String,
    last_error: Option<String>,
    numbers: Vec<TrustedNumber>,
}

#[derive(Serialize, Clone)]
struct CertItemView {
    serial_number: String,
    name: String,
    machine_name: String,
    expiration_date: String,
}

#[derive(Serialize, Clone)]
struct CertRevokeEvent {
    nonce: u64,
    certs: Vec<CertItemView>,
}

pub async fn sign_in(
    state: Arc<AppState>,
    apple_id: String,
    password: String,
) -> SvcResult<AccountView> {
    let password = Zeroizing::new(password);
    let email = apple_id.trim().to_string();
    if email.is_empty() || password.is_empty() {
        return Err(ApiError::msg("请输入完整的 Apple ID 与密码。"));
    }

    let _op_guard = ActiveOperationGuard::try_acquire(state.clone(), ActiveOperation::SigningIn)
        .map_err(op_busy_error)?;

    let settings = load_settings();
    let active_anisette_url = select_healthy_anisette(&settings.anisette_url).await;
    let storage = KeyringStorage::new(KEYRING_SERVICE.to_string());
    let anisette =
        RemoteV3AnisetteProvider::new(&active_anisette_url, Box::new(storage), "0".to_string())
            .map_err(|e| ApiError::msg(format!("初始化 Anisette 认证服务失败：{e}")))?;

    let state_for_2fa = state.clone();
    let get_2fa = move |params: TwoFactorCallbackParams| {
        let state_inner = state_for_2fa.clone();
        async move {
            let hint = if params.sms {
                params
                    .numbers
                    .iter()
                    .find(|n| Some(n.id) == params.selected_number_id)
                    .map(|n| format!("验证码已发送至手机 {}", n.number_with_dial_code))
                    .unwrap_or_else(|| "请输入短信收到的 6 位验证码".into())
            } else {
                "请在其他已登录的苹果设备上查看 6 位双重认证验证码".into()
            };

            let nonce = state_inner.twofa_nonce.fetch_add(1, Ordering::SeqCst);
            let (tx, rx) = oneshot::channel::<TwoFactorCallbackResponse>();
            *state_inner.twofa_tx.lock().await = Some((nonce, tx));
            state_inner.emit_event(
                "twofa-required",
                serde_json::to_value(TwoFactorEvent {
                    nonce,
                    sms: params.sms,
                    unknown: params.unknown,
                    hint,
                    last_error: params.last_error,
                    numbers: params.numbers,
                })
                .unwrap_or_default(),
            );

            match tokio::time::timeout(Duration::from_secs(TWOFA_TIMEOUT_SECS), rx).await {
                Ok(Ok(resp)) => Ok(resp),
                Ok(Err(_)) => Err(report!("已取消双重认证")),
                Err(_) => {
                    let mut guard = state_inner.twofa_tx.lock().await;
                    if matches!(guard.as_ref(), Some((n, _)) if *n == nonce) {
                        guard.take();
                    }
                    Err(report!("等待双重认证验证码超时（5 分钟），请重新登录"))
                }
            }
        }
    };

    let login_res = AppleAccount::builder(&email)
        .anisette_provider(anisette)
        .login(password.as_str(), get_2fa)
        .await;
    drop(password);

    let mut account = login_res
        .map_err(|e| ApiError::msg(humanize_sideload_error(&format!("Apple 账户登录失败：{e}"))))?;

    let mut dev_session = tokio::time::timeout(
        Duration::from_secs(40),
        DeveloperSession::from_account(&mut account),
    )
    .await
    .map_err(|_| ApiError::msg("获取 Apple 开发者会话超时，请检查网络连接后重试。"))?
    .map_err(|e| {
        ApiError::msg(humanize_sideload_error(&format!(
            "获取 Apple 开发者会话失败：{e}"
        )))
    })?;

    let (team_id, paid_team) =
        match tokio::time::timeout(Duration::from_secs(40), dev_session.list_teams()).await {
            Ok(Ok(teams)) => {
                if let Some(t) = teams.first() {
                    let is_paid = t
                        .r#type
                        .as_deref()
                        .is_some_and(|ty| !ty.is_empty() && !ty.eq_ignore_ascii_case("free"));
                    (Some(t.team_id.clone()), is_paid)
                } else {
                    (None, false)
                }
            }
            Ok(Err(_)) => (None, false),
            Err(_) => {
                return Err(ApiError::msg(
                    "获取 Apple 开发者团队列表超时，请检查网络连接后重试。",
                ));
            }
        };

    let state_for_certs = state.clone();
    let max_certs_cb: MaxCertsCallbackBox = Box::new(move |certs: Vec<DevelopmentCertificate>| {
        let state_inner = state_for_certs.clone();
        Box::pin(async move {
            let views: Vec<CertItemView> = certs
                .iter()
                .filter_map(|c| {
                    let serial = c.serial_number.clone()?;
                    Some(CertItemView {
                        serial_number: serial,
                        name: c
                            .name
                            .clone()
                            .unwrap_or_else(|| "Apple Development".to_string()),
                        machine_name: c
                            .machine_name
                            .clone()
                            .unwrap_or_else(|| "未知设备".to_string()),
                        expiration_date: c
                            .expiration_date
                            .as_ref()
                            .map(|d| d.to_xml_format())
                            .unwrap_or_default(),
                    })
                })
                .collect();

            if views.is_empty() {
                return Ok(None);
            }

            let nonce = state_inner.cert_revoke_nonce.fetch_add(1, Ordering::SeqCst);
            let (tx, rx) = oneshot::channel::<Option<Vec<String>>>();
            *state_inner.cert_revoke_tx.lock().await = Some((nonce, tx));
            state_inner.emit_event(
                "cert-revoke-required",
                serde_json::to_value(CertRevokeEvent {
                    nonce,
                    certs: views,
                })
                .unwrap_or_default(),
            );

            match tokio::time::timeout(Duration::from_secs(CERT_PROMPT_TIMEOUT_SECS), rx).await {
                Ok(Ok(selected)) => Ok(selected),
                Ok(Err(_)) => Ok(None),
                Err(_) => {
                    let mut guard = state_inner.cert_revoke_tx.lock().await;
                    if matches!(guard.as_ref(), Some((n, _)) if *n == nonce) {
                        guard.take();
                    }
                    Err(report!("等待证书撤销确认超时，已取消安装"))
                }
            }
        })
    });

    let sideloader = SideloaderBuilder::<MaxCertsCallbackBox, ExtensionsBehaviorCallbackBox>::new(
        dev_session,
        email.clone(),
    )
    .team_selection(TeamSelection::First)
    .max_certs_behavior(MaxCertsBehavior::Prompt(max_certs_cb))
    .extensions_behavior(ExtensionsBehaviorSelection::Fixed(
        ExtensionsBehavior::RegisterAll,
    ))
    .storage(Box::new(KeyringStorage::new(KEYRING_SERVICE.to_string())))
    .machine_name("MistakeBook Setup".to_string())
    .build();

    *state.auth.lock().await = Some(AuthSession {
        apple_id: email.clone(),
        team_id: team_id.clone(),
        paid_team,
        sideloader,
    });
    *state.team_id.write().await = team_id;
    *state.signed_in_apple_id.write().await = Some(email.clone());
    Ok(AccountView {
        signed_in: true,
        apple_id: Some(email),
    })
}

pub async fn submit_2fa(
    state: Arc<AppState>,
    nonce: u64,
    action: String,
    code: Option<String>,
    number_id: Option<u32>,
) -> SvcResult<()> {
    let mut guard = state.twofa_tx.lock().await;
    match guard.as_ref() {
        Some((expected, _)) if *expected == nonce => {}
        Some(_) => {
            return Err(ApiError::msg(
                "该验证码弹窗已过期，请使用最新弹出的验证窗口。",
            ));
        }
        None => {
            return Err(ApiError::msg("当前没有等待中的双重认证请求。"));
        }
    }
    let (_, tx) = guard.take().unwrap();
    drop(guard);

    let resp = match action.as_str() {
        "resend" => TwoFactorCallbackResponse::ResendCode,
        "devices" => TwoFactorCallbackResponse::SendToDevices,
        "sms" => TwoFactorCallbackResponse::SendSms(number_id.unwrap_or(1)),
        "cancel" => TwoFactorCallbackResponse::Abort,
        _ => TwoFactorCallbackResponse::SubmitCode(code.unwrap_or_default().trim().to_string()),
    };
    let _ = tx.send(resp);
    Ok(())
}

pub async fn submit_cert_revoke(
    state: Arc<AppState>,
    nonce: u64,
    serials: Option<Vec<String>>,
) -> SvcResult<()> {
    let mut guard = state.cert_revoke_tx.lock().await;
    match guard.as_ref() {
        Some((expected, _)) if *expected == nonce => {}
        Some(_) => return Err(ApiError::msg("证书确认窗口已过期。")),
        None => return Err(ApiError::msg("当前没有等待中的证书确认请求。")),
    }
    let (_, tx) = guard.take().unwrap();
    drop(guard);
    let normalized = serials.filter(|list| !list.is_empty());
    let _ = tx.send(normalized);
    Ok(())
}

pub async fn sign_out(state: Arc<AppState>) -> SvcResult<()> {
    let _op_guard = ActiveOperationGuard::try_acquire(state.clone(), ActiveOperation::SigningOut)
        .map_err(op_busy_error)?;

    let removed_email = state.signed_in_apple_id.write().await.take();
    *state.team_id.write().await = None;
    *state.auth.lock().await = None;
    if let Some((_, tx)) = state.twofa_tx.lock().await.take() {
        let _ = tx.send(TwoFactorCallbackResponse::Abort);
    }
    if let Some((_, tx)) = state.cert_revoke_tx.lock().await.take() {
        let _ = tx.send(None);
    }

    let storage = KeyringStorage::new(KEYRING_SERVICE.to_string());
    if let Some(email) = removed_email {
        let mut hasher = Sha256::new();
        hasher.update(email.as_bytes());
        let email_hash = hex::encode(hasher.finalize());
        let _ = storage.delete(&format!("{email_hash}/key"));
    }
    let _ = storage.delete(ANISETTE_STATE_KEY);
    Ok(())
}

pub async fn latest_release() -> SvcResult<ReleaseInfo> {
    release::latest().await.map_err(ApiError::msg)
}

pub async fn release_by_tag(tag: String) -> SvcResult<ReleaseInfo> {
    release::by_tag(&tag).await.map_err(ApiError::msg)
}

pub async fn check_updates(
    channel: Option<String>,
    timeout_ms: Option<u64>,
) -> SvcResult<DualUpdateCheckResult> {
    release::check_dual_updates(channel, timeout_ms)
        .await
        .map_err(ApiError::msg)
}

pub async fn check_desktop_self_update(
    current_version: Option<String>,
    channel: Option<String>,
) -> SvcResult<DesktopSelfUpdateInfo> {
    let ver = current_version
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    release::check_desktop_self_update(&ver, channel)
        .await
        .map_err(ApiError::msg)
}

pub async fn download_and_verify_desktop_update(
    state: Arc<AppState>,
    url: String,
    expected_sha256: String,
    dest_path: Option<String>,
    mirror_override: Option<String>,
) -> SvcResult<DesktopUpdateDownloadResult> {
    release::download_and_verify_desktop_update(
        state,
        &url,
        &expected_sha256,
        dest_path.as_deref(),
        mirror_override.as_deref(),
    )
    .await
    .map_err(ApiError::msg)
}

pub fn cancel_desktop_self_update(state: Arc<AppState>) {
    state.desktop_update_cancel.store(true, Ordering::SeqCst);
}

pub fn cleanup_desktop_update_cache() -> usize {
    release::cleanup_desktop_update_cache()
}

pub fn get_settings() -> AppSettings {
    load_settings()
}

pub async fn update_settings(settings: AppSettings) -> SvcResult<()> {
    save_settings(&settings).map_err(ApiError::msg)?;
    release::invalidate_cache().await;
    Ok(())
}

pub fn list_records() -> Vec<DeviceRecord> {
    load_records()
}

pub fn forget_phone(udid: String) -> SvcResult<()> {
    remove_record(&udid).map_err(ApiError::msg)
}

pub fn expiry_reminders() -> Vec<ExpiryReminder> {
    compute_expiry_reminders(&load_records(), now_unix())
}

pub fn check_windows_driver_health() -> WindowsDriverHealth {
    health::check_windows_driver_health()
}

pub fn list_local_backups(device_name: Option<String>) -> Vec<LocalBackupEntry> {
    backup::list_local_backups(None, device_name.as_deref())
}

pub fn redact_text(input: &str) -> String {
    redact_sensitive_text(input)
}

pub fn humanize_error(input: &str) -> String {
    humanize_sideload_error(input)
}

#[allow(clippy::too_many_arguments)]
pub async fn install_app(
    state: Arc<AppState>,
    udid: Option<String>,
    local_ipa: Option<String>,
    source: Option<String>,
    target_tag: Option<String>,
    prefer_wireless: bool,
) -> SvcResult<DeviceRecord> {
    let _op_guard = ActiveOperationGuard::try_acquire(state.clone(), ActiveOperation::Installing)
        .map_err(op_busy_error)?;

    let task_source = source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if prefer_wireless {
            "wireless-renew"
        } else {
            "setup"
        })
        .to_string();

    if state.signed_in_apple_id.read().await.is_none() {
        return Err(ApiError::msg("请先在第 2 步登录你的 Apple 账户。"));
    }

    let mut mux = UsbmuxdConnection::default()
        .await
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?;
    let devs = mux
        .get_devices()
        .await
        .map_err(|e| ApiError::msg(format!("读取设备失败：{e}")))?;

    let dev = select_preferred_device(devs, udid.as_deref(), prefer_wireless).ok_or_else(|| {
        if prefer_wireless {
            ApiError::msg("未在局域网或 USB 上检测到已配对的 iPhone，请确认手机与电脑在同一 Wi-Fi 并已解锁屏幕。")
        } else {
            ApiError::msg("未检测到 iPhone，请连接数据线并解锁屏幕。")
        }
    })?;
    let used_connection = match dev.connection_type {
        Connection::Network(_) => "Wi-Fi".to_string(),
        Connection::Usb | Connection::Unknown(_) => "USB".to_string(),
    };
    let target_udid = dev.udid.clone();
    let provider = dev.to_provider(
        UsbmuxdAddr::from_env_var().unwrap_or_default(),
        "mistakebook-setup",
    );

    let mut phone_name = target_udid.chars().take(12).collect::<String>();
    let mut ios = String::new();
    let mut paired = false;
    let mut locked = false;
    match LockdownClient::connect(&provider).await {
        Ok(mut lockdown) => {
            if let Ok(pairing) = provider.get_pairing_file().await {
                match lockdown.start_session(&pairing).await {
                    Ok(_) => paired = true,
                    Err(IdeviceError::PasswordProtected) => locked = true,
                    Err(_) => {}
                }
            }
            if let Ok(v) = lockdown.get_value(Some("DeviceName"), None).await
                && let Some(s) = v.as_string()
            {
                phone_name = s.to_string();
            }
            if let Ok(v) = lockdown.get_value(Some("ProductVersion"), None).await
                && let Some(s) = v.as_string()
            {
                ios = s.to_string();
            }
        }
        Err(IdeviceError::PasswordProtected) => locked = true,
        Err(_) => {}
    }

    if locked {
        return Err(ApiError::msg(
            "iPhone 当前处于锁屏状态，请先解锁屏幕后再点击安装。",
        ));
    }

    if !paired {
        return Err(ApiError::msg(
            "这台 iPhone 尚未信任此电脑。请先在第 1 步点击「配对并信任此电脑」，并在手机上点「信任」+ 输入锁屏密码。",
        ));
    }

    if let Ok(mut amfi) = AmfiClient::connect(&provider).await
        && let Ok(false) = amfi.get_developer_mode_status().await
    {
        let _ = amfi.reveal_developer_mode_option_in_ui().await;
        return Err(ApiError::msg(
            "iPhone 尚未开启「开发者模式」。已自动在手机上显示开关：请前往「设置 → 隐私与安全性 → 开发者模式」开启并重启手机，重启后点「打开」再回到此处点击安装。",
        ));
    }

    let (ipa_path, release_tag) = match local_ipa.filter(|s| !s.trim().is_empty()) {
        Some(p) => {
            let pb = PathBuf::from(&p);
            validate_local_ipa(&pb).map_err(ApiError::msg)?;
            (pb, "local".to_string())
        }
        None => {
            let pinned_tag = target_tag
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("local"));
            let rel = match pinned_tag {
                Some(tag) => release::by_tag(tag).await.map_err(ApiError::msg)?,
                None => release::latest().await.map_err(ApiError::msg)?,
            };
            let pb = release::download(&state, &rel, &task_source)
                .await
                .map_err(ApiError::msg)?;
            (pb, rel.tag)
        }
    };

    state.emit_progress(
        &task_source,
        format!("正在通过 {used_connection} 使用个人证书签名并安装「错题本」…"),
        45,
    );

    let state_for_cb = state.clone();
    let source_for_cb = task_source.clone();
    let progress_cb = move |p: f32| {
        let pct = 45 + (p.clamp(0.0, 1.0) * 53.0) as u32;
        state_for_cb.emit_progress(
            &source_for_cb,
            format!("正在写入并安装到 iPhone… ({pct}%)"),
            pct,
        );
        std::future::ready(())
    };

    let mut auth_guard: OwnedMutexGuard<Option<AuthSession>> =
        state.auth.clone().lock_owned().await;
    let (install_res, apple_id, team_id, paid_team) = {
        let session = auth_guard
            .as_mut()
            .ok_or_else(|| ApiError::msg("请先在第 2 步登录你的 Apple 账户。"))?;
        let res = tokio::time::timeout(
            Duration::from_secs(INSTALL_TIMEOUT_SECS),
            session
                .sideloader
                .install_app(&provider, ipa_path, false, Some(progress_cb), None),
        )
        .await;
        (
            res,
            session.apple_id.clone(),
            session.team_id.clone(),
            session.paid_team,
        )
    };
    drop(auth_guard);

    match install_res {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => {
            return Err(ApiError::msg(humanize_sideload_error(&format!(
                "签名或安装失败：{e}"
            ))));
        }
        Err(_) => {
            return Err(ApiError::msg(
                "签名与安装超时（超过 10 分钟），请检查连接与网络后重试。",
            ));
        }
    }

    state.emit_progress(
        &task_source,
        "正在写入本机续签凭证（Pairing File）到「错题本」沙盒…",
        96,
    );

    let mut pairing_injected = false;
    let mut installed_bundle_id: Option<String> = None;
    let mut pairing_error: Option<String> = None;

    match pairing::build_device_pairing_bytes(&mut mux, &provider, &target_udid).await {
        Ok(pairing_bytes) => {
            match pairing::inject_pairing_into_sandbox(
                &provider,
                None,
                team_id.as_deref(),
                &pairing_bytes,
            )
            .await
            {
                Ok(actual_bundle_id) => {
                    installed_bundle_id = Some(actual_bundle_id);
                    pairing_injected = true;
                }
                Err(e) => {
                    log::warn!("Auto pairing injection failed (non-fatal): {e}");
                    pairing_error = Some(e);
                }
            }
        }
        Err(e) => {
            log::warn!("Build device pairing bytes failed (non-fatal): {e}");
            pairing_error = Some(e);
        }
    }

    let previous = load_records().into_iter().find(|r| r.udid == target_udid);
    let now = now_unix();
    let valid_days: i64 = if paid_team {
        PAID_CERT_VALID_DAYS
    } else {
        FREE_CERT_VALID_DAYS
    };
    let record = DeviceRecord {
        udid: target_udid,
        phone_name,
        ios,
        apple_id,
        release_tag,
        signed_at: now,
        expires_at: now + valid_days * 86_400,
        paid_team,
        pairing_injected,
        installed_bundle_id,
        pairing_error,
        last_connection: Some(used_connection),
        last_backup_at: previous.as_ref().and_then(|r| r.last_backup_at),
        last_backup_path: previous.as_ref().and_then(|r| r.last_backup_path.clone()),
        last_backup_sha256: previous.as_ref().and_then(|r| r.last_backup_sha256.clone()),
    };
    put_record(record.clone()).map_err(ApiError::msg)?;
    state.emit_progress(
        &task_source,
        if pairing_injected {
            "「错题本」已安装并写入本机续签凭证，后续可在手机端直接续签！"
        } else {
            "「错题本」已安装到你的 iPhone！"
        },
        100,
    );
    Ok(record)
}

async fn connect_device(
    udid: &str,
    prefer_wireless: bool,
) -> SvcResult<(UsbmuxdConnection, idevice::provider::UsbmuxdProvider)> {
    let mut mux = UsbmuxdConnection::default()
        .await
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?;
    let devs = mux
        .get_devices()
        .await
        .map_err(|e| ApiError::msg(format!("读取设备列表失败：{e}")))?;
    let dev = select_preferred_device(devs, Some(udid), prefer_wireless)
        .ok_or_else(|| ApiError::msg("未找到选中的 iPhone，请检查连接并解锁屏幕。"))?;
    let provider = dev.to_provider(
        UsbmuxdAddr::from_env_var().unwrap_or_default(),
        "mistakebook-setup",
    );
    Ok((mux, provider))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairingInjectResult {
    pub udid: String,
    pub bundle_id: String,
    pub sandbox_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairingExportResult {
    pub udid: String,
    pub path: String,
    pub size: usize,
}

pub async fn inject_pairing_file(
    state: Arc<AppState>,
    udid: String,
) -> SvcResult<PairingInjectResult> {
    let _op_guard = ActiveOperationGuard::try_acquire(state.clone(), ActiveOperation::Pairing)
        .map_err(op_busy_error)?;
    let preferred_team_id = state.team_id.read().await.clone();
    let saved_bundle_id = load_records()
        .into_iter()
        .find(|r| r.udid == udid)
        .and_then(|r| r.installed_bundle_id);
    let (mut mux, provider) = connect_device(&udid, false).await?;
    let pairing_bytes = Zeroizing::new(
        pairing::build_device_pairing_bytes(&mut mux, &provider, &udid)
            .await
            .map_err(ApiError::msg)?,
    );
    let bundle_id = pairing::inject_pairing_into_sandbox(
        &provider,
        saved_bundle_id.as_deref(),
        preferred_team_id.as_deref(),
        &pairing_bytes,
    )
    .await
    .map_err(ApiError::msg)?;

    let _ = update_record_pairing(&udid, &bundle_id);

    Ok(PairingInjectResult {
        udid,
        bundle_id,
        sandbox_path: pairing::SANDBOX_PAIRING_PATH.to_string(),
    })
}

pub async fn export_pairing_file(
    state: Arc<AppState>,
    udid: String,
    save_path: String,
) -> SvcResult<PairingExportResult> {
    let _op_guard = ActiveOperationGuard::try_acquire(state, ActiveOperation::Pairing)
        .map_err(op_busy_error)?;
    let trimmed_path = save_path.trim();
    if trimmed_path.is_empty() {
        return Err(ApiError::msg("请选择配对文件保存位置。"));
    }
    let (mut mux, provider) = connect_device(&udid, false).await?;
    let pairing_bytes = Zeroizing::new(
        pairing::build_device_pairing_bytes(&mut mux, &provider, &udid)
            .await
            .map_err(ApiError::msg)?,
    );
    let dest = PathBuf::from(trimmed_path);
    atomic_write_private(&dest, &pairing_bytes)
        .map_err(|e| ApiError::msg(format!("导出配对文件失败：{e}")))?;
    Ok(PairingExportResult {
        udid,
        path: dest.to_string_lossy().to_string(),
        size: pairing_bytes.len(),
    })
}

/// Silently polls auto-backup for a specific device or all connected paired devices.
/// Zero errors are emitted if LiveContainer or the app container/meta file is absent.
pub async fn poll_auto_backup(
    state: Arc<AppState>,
    udid: Option<String>,
) -> SvcResult<Vec<AutoBackupPullResult>> {
    let _poll_guard = state.backup_poll_lock.lock().await;
    let preferred_team_id = state.team_id.read().await.clone();
    let records = load_records();

    let mut mux = match UsbmuxdConnection::default().await {
        Ok(m) => m,
        Err(_) => return Ok(Vec::new()),
    };
    let mut devs = match mux.get_devices().await {
        Ok(d) => d,
        Err(_) => return Ok(Vec::new()),
    };
    devs.sort_by_key(|d| connection_priority(&d.connection_type, false));

    let mut seen = std::collections::HashSet::new();
    let mut results = Vec::new();
    for dev in devs {
        if let Some(ref target) = udid
            && dev.udid != *target
        {
            continue;
        }
        if !seen.insert(dev.udid.clone()) {
            continue;
        }
        let provider = dev.to_provider(
            UsbmuxdAddr::from_env_var().unwrap_or_default(),
            "mistakebook-setup",
        );
        let rec = records.iter().find(|r| r.udid == dev.udid);
        let mut device_name = rec
            .map(|r| r.phone_name.clone())
            .unwrap_or_else(|| dev.udid.chars().take(12).collect());
        if let Ok(mut lc) = LockdownClient::connect(&provider).await
            && let Ok(val) = lc.get_value(Some("DeviceName"), None).await
            && let Some(s) = val.as_string()
        {
            device_name = s.to_string();
        }
        let bundle_hint = rec.and_then(|r| r.installed_bundle_id.as_deref());
        let res = backup::try_pull_auto_backup(
            &provider,
            &dev.udid,
            &device_name,
            bundle_hint,
            preferred_team_id.as_deref(),
            None,
        )
        .await
        .map_err(ApiError::msg)?;
        if res.status == "pulled" {
            state.emit_event(
                "auto-backup-updated",
                serde_json::to_value(&res).unwrap_or_default(),
            );
        }
        results.push(res);
    }

    Ok(results)
}

pub async fn push_backup_to_device(
    state: Arc<AppState>,
    udid: String,
    backup_path: String,
) -> SvcResult<PushRestoreResult> {
    let _op_guard = ActiveOperationGuard::try_acquire(state.clone(), ActiveOperation::Pairing)
        .map_err(op_busy_error)?;
    let preferred_team_id = state.team_id.read().await.clone();
    let saved_bundle_id = load_records()
        .into_iter()
        .find(|r| r.udid == udid)
        .and_then(|r| r.installed_bundle_id);
    let (_mux, provider) = connect_device(&udid, false).await?;
    backup::push_backup_to_device(
        &provider,
        &udid,
        saved_bundle_id.as_deref(),
        preferred_team_id.as_deref(),
        Path::new(backup_path.trim()),
    )
    .await
    .map_err(ApiError::msg)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairingClipboardResult {
    pub udid: String,
    pub clear_after_secs: u64,
}

fn sha256_text_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex::encode(hasher.finalize())
}

fn should_clear_clipboard_for_hash(current_text: &str, expected_hash: &str) -> bool {
    sha256_text_hex(current_text) == expected_hash
}

#[cfg(target_os = "windows")]
fn copy_sensitive_text_sync_unlocked(_state: &Arc<AppState>, text: &str) -> Result<(), String> {
    use arboard::SetExtWindows;
    let mut clipboard =
        arboard::Clipboard::new().map_err(|e| format!("无法访问系统剪贴板：{e}"))?;
    clipboard
        .set()
        .exclude_from_history()
        .exclude_from_cloud()
        .text(text)
        .map_err(|e| format!("写入系统剪贴板失败：{e}"))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn copy_sensitive_text_sync_unlocked(_state: &Arc<AppState>, text: &str) -> Result<(), String> {
    use arboard::SetExtApple;
    let mut clipboard =
        arboard::Clipboard::new().map_err(|e| format!("无法访问系统剪贴板：{e}"))?;
    clipboard
        .set()
        .exclude_from_history()
        .text(text)
        .map_err(|e| format!("写入系统剪贴板失败：{e}"))?;
    Ok(())
}

#[cfg(target_os = "linux")]
fn copy_sensitive_text_sync_unlocked(state: &Arc<AppState>, text: &str) -> Result<(), String> {
    use arboard::SetExtLinux;
    let mut guard = state
        .linux_clipboard
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = Some(arboard::Clipboard::new().map_err(|e| format!("无法访问系统剪贴板：{e}"))?);
    }
    let clipboard = guard.as_mut().expect("linux clipboard initialized");
    clipboard
        .set()
        .exclude_from_history()
        .text(text)
        .map_err(|e| format!("写入系统剪贴板失败：{e}"))?;
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn copy_sensitive_text_sync_unlocked(_state: &Arc<AppState>, text: &str) -> Result<(), String> {
    let mut clipboard =
        arboard::Clipboard::new().map_err(|e| format!("无法访问系统剪贴板：{e}"))?;
    clipboard
        .set_text(text.to_owned())
        .map_err(|e| format!("写入系统剪贴板失败：{e}"))?;
    Ok(())
}

#[cfg(target_os = "linux")]
fn clear_system_clipboard_if_hash_matches_unlocked(
    state: &Arc<AppState>,
    expected_hash: &str,
) -> bool {
    let mut guard = state
        .linux_clipboard
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        match arboard::Clipboard::new() {
            Ok(cb) => *guard = Some(cb),
            Err(_) => return false,
        }
    }
    let Some(clipboard) = guard.as_mut() else {
        return false;
    };
    let Ok(current) = clipboard.get_text().map(Zeroizing::new) else {
        return false;
    };
    if !should_clear_clipboard_for_hash(current.as_str(), expected_hash) {
        return false;
    }
    clipboard
        .clear()
        .or_else(|_| clipboard.set_text(String::new()))
        .is_ok()
}

#[cfg(not(target_os = "linux"))]
fn clear_system_clipboard_if_hash_matches_unlocked(
    _state: &Arc<AppState>,
    expected_hash: &str,
) -> bool {
    let Ok(mut clipboard) = arboard::Clipboard::new() else {
        return false;
    };
    let Ok(current) = clipboard.get_text().map(Zeroizing::new) else {
        return false;
    };
    if !should_clear_clipboard_for_hash(current.as_str(), expected_hash) {
        return false;
    }
    clipboard
        .clear()
        .or_else(|_| clipboard.set_text(String::new()))
        .is_ok()
}

pub fn clear_clipboard_on_exit(state: &Arc<AppState>) {
    let _sync_guard = state
        .clipboard_sync_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    state.clipboard_clear_gen.fetch_add(1, Ordering::SeqCst);
    let pending = {
        let mut guard = state
            .pending_clipboard
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.take()
    };
    if let Some((_nonce, expected_hash)) = pending {
        let _ = clear_system_clipboard_if_hash_matches_unlocked(state, expected_hash.as_str());
    }
    #[cfg(target_os = "linux")]
    {
        let mut guard = state
            .linux_clipboard
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }
}

pub async fn copy_pairing_scheme_url(
    state: Arc<AppState>,
    udid: String,
) -> SvcResult<PairingClipboardResult> {
    let _op_guard = ActiveOperationGuard::try_acquire(state.clone(), ActiveOperation::Pairing)
        .map_err(op_busy_error)?;
    let (mut mux, provider) = connect_device(&udid, false).await?;
    let pairing_bytes = Zeroizing::new(
        pairing::build_device_pairing_bytes(&mut mux, &provider, &udid)
            .await
            .map_err(ApiError::msg)?,
    );
    let url = Zeroizing::new(pairing::build_pairing_scheme_url(&pairing_bytes));
    let expected_hash = Zeroizing::new(sha256_text_hex(url.as_str()));

    let state_arc = state.clone();
    let generation = {
        let _clip_guard = state_arc.clipboard_op_lock.lock().await;
        let state_copy = state_arc.clone();
        let url_copy = url;
        tokio::task::spawn_blocking(move || {
            let _sync_guard = state_copy
                .clipboard_sync_lock
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            copy_sensitive_text_sync_unlocked(&state_copy, url_copy.as_str())
        })
        .await
        .map_err(|e| ApiError::msg(format!("复制剪贴板任务异常中断：{e}")))?
        .map_err(ApiError::msg)?;
        let next_gen = state_arc.clipboard_clear_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let mut guard = state_arc
            .pending_clipboard
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some((next_gen, expected_hash));
        next_gen
    };

    let state_bg = state_arc;
    let udid_bg = udid.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(PAIRING_CLIPBOARD_CLEAR_SECS)).await;
        let cleared = {
            let _clip_guard = state_bg.clipboard_op_lock.lock().await;
            let claimed_hash = {
                let mut guard = state_bg
                    .pending_clipboard
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                match guard.as_ref() {
                    Some((cur_nonce, _)) if *cur_nonce == generation => {
                        guard.take().map(|(_, hash)| hash)
                    }
                    _ => None,
                }
            };
            match claimed_hash {
                Some(hash_for_clear)
                    if state_bg.clipboard_clear_gen.load(Ordering::SeqCst) == generation =>
                {
                    let state_clear = state_bg.clone();
                    tokio::task::spawn_blocking(move || {
                        let _sync_guard = state_clear
                            .clipboard_sync_lock
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        clear_system_clipboard_if_hash_matches_unlocked(
                            &state_clear,
                            hash_for_clear.as_str(),
                        )
                    })
                    .await
                    .unwrap_or(false)
                }
                _ => false,
            }
        };
        if cleared {
            state_bg.emit_event(
                "pairing-clipboard-cleared",
                serde_json::json!({
                    "udid": udid_bg,
                    "cleared": true,
                }),
            );
        }
    });

    Ok(PairingClipboardResult {
        udid,
        clear_after_secs: PAIRING_CLIPBOARD_CLEAR_SECS,
    })
}
