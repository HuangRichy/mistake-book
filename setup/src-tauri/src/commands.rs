use crate::pairing;
use crate::release::{self, ReleaseInfo};
use crate::state::{
    ActiveOperation, AppSettings, AppState, AuthSession, BUNDLE_ID, DEFAULT_ANISETTE_NODES,
    DEFAULT_ANISETTE_V3_URL, DeviceRecord, GITHUB_REPO, KEYRING_SERVICE,
    atomic_write_exported_file, data_dir, has_anisette_cache, load_records, load_settings,
    now_unix, put_record, remove_record, reset_anisette_cache as clear_anisette_cache_store,
    run_anisette_schema_migration_if_needed, save_settings, update_record_pairing,
};
use idevice::amfi::AmfiClient;
use idevice::lockdown::LockdownClient;
use idevice::provider::IdeviceProvider;
use idevice::usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection};
use idevice::{IdeviceError, IdeviceService};
use isideload::{
    anisette::remote_v3::RemoteV3AnisetteProvider,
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
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{OwnedMutexGuard, oneshot};
use zeroize::Zeroizing;

const MAX_LOCAL_IPA_BYTES: u64 = 512 * 1024 * 1024;
const TWOFA_TIMEOUT_SECS: u64 = 300;
const CERT_PROMPT_TIMEOUT_SECS: u64 = 180;
const INSTALL_TIMEOUT_SECS: u64 = 600;
const ANISETTE_PROBE_TIMEOUT_SECS: u64 = 8;

#[derive(Serialize)]
pub struct ApiError {
    pub kind: &'static str,
    pub message: String,
}

impl ApiError {
    fn msg(message: impl Into<String>) -> Self {
        Self {
            kind: "message",
            message: message.into(),
        }
    }
    fn usbmuxd(message: impl Into<String>) -> Self {
        Self {
            kind: "usbmuxd",
            message: message.into(),
        }
    }
}

type CmdResult<T> = Result<T, ApiError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LoginRetryKind {
    AnisetteDirty,
    Auth20970,
}

fn classify_login_retry_reason(err_text: &str) -> Option<LoginRetryKind> {
    let lower = err_text.to_ascii_lowercase();
    if lower.contains("-20209")
        || lower.contains("-22406")
        || lower.contains("account has been locked")
        || lower.contains("abort")
        || lower.contains("cancel")
        || lower.contains("已取消")
        || lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("超时")
    {
        return None;
    }
    if lower.contains("-22410")
        || lower.contains("-22421")
        || lower.contains("provisioning")
        || lower.contains("adi.pb")
        || lower.contains("adi_pb")
        || lower.contains("md-lu")
        || lower.contains("x-apple-i-md")
        || lower.contains("hsc == 434")
        || lower.contains("resync failed")
        || lower.contains("anisette")
    {
        return Some(LoginRetryKind::AnisetteDirty);
    }
    if lower.contains("-20970") {
        return Some(LoginRetryKind::Auth20970);
    }
    None
}

fn normalize_anisette_url_for_compare(url: &str) -> String {
    url.trim().trim_end_matches('/').to_ascii_lowercase()
}

/// 单一互斥状态机 RAII 守卫：统一互斥 sign_in / sign_out / install，彻底消除双锁 TOCTOU 窗口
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
        ActiveOperation::Clearing => ApiError::msg("正在重置登录缓存中，请稍后再试。"),
    }
}

fn humanize_sideload_error(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("maximum number of installed apps")
        || lower.contains("3 active")
        || lower.contains("max installed apps")
        || lower.contains("free provisioning") && lower.contains("3")
    {
        return "免费 Apple ID 最多同时在手机上激活 3 个自签名应用。请先卸载一个旧的自签名应用或更换另一个免费 Apple ID 重试。".into();
    }
    if lower.contains("maximum number of registered app ids")
        || lower.contains("10 app ids")
        || lower.contains("limit of 10")
    {
        return "免费 Apple ID 每 7 天最多注册 10 个 App ID，本周额度已用完。请等待旧 App ID 到期后重试，或换一个 Apple ID 登录。".into();
    }
    if lower.contains("7460") || lower.contains("maximum number of certificates") {
        return "该 Apple ID 的开发证书数量已达上限（最多 2 个），且未确认撤销旧证书，已取消本次安装。".into();
    }
    if lower.contains("account has been locked") || lower.contains("-20209") {
        return "该 Apple ID 已被苹果临时锁定，请前往 iforgot.apple.com 解锁后再登录。".into();
    }
    if lower.contains("-20970")
        || lower.contains("bad credentials")
        || lower.contains("your apple id or password was incorrect")
        || lower.contains("-20101")
        || lower.contains("-22406")
    {
        return "Apple ID 或密码不正确，请核对主邮箱与主密码（勿使用 App 专用密码）；若仍报错，可在设置中点击「重置登录缓存」后再试。".into();
    }
    if lower.contains("-22410") || lower.contains("-22421") {
        return "Anisette 验证服务状态异常，请在设置中点击「重置登录缓存」或切换 Anisette 服务器后重试。".into();
    }
    if lower.contains("terms") && (lower.contains("agreement") || lower.contains("accept")) {
        return "请在网页登录 developer.apple.com 同意最新的 Apple 开发者协议后再试。".into();
    }
    if lower.contains("developer mode") {
        return "iPhone 尚未开启「开发者模式」，请在「设置 → 隐私与安全性 → 开发者模式」中开启并重启手机。".into();
    }
    if lower.contains("passwordprotected") || lower.contains("password protected") {
        return "iPhone 当前处于锁屏状态，请先解锁屏幕后再试。".into();
    }
    if lower.contains("timed out") || lower.contains("timeout") {
        return format!("操作超时，请检查网络连接与数据线连接后重试。（详情：{raw}）");
    }
    raw.to_string()
}

fn validate_local_ipa(path: &Path) -> Result<(), String> {
    let ext_ok = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("ipa"))
        .unwrap_or(false);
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

#[derive(Serialize)]
pub struct AppInfo {
    pub version: String,
    pub os: String,
    pub data_dir: String,
    pub repo: String,
    pub bundle_id: String,
    pub default_anisette_url: String,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        data_dir: data_dir().to_string_lossy().to_string(),
        repo: GITHUB_REPO.to_string(),
        bundle_id: BUNDLE_ID.to_string(),
        default_anisette_url: DEFAULT_ANISETTE_V3_URL.to_string(),
    }
}

#[derive(Serialize)]
pub struct PhoneView {
    pub udid: String,
    pub name: String,
    pub ios: String,
    pub connection: String,
    pub paired: bool,
    pub locked: bool,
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

fn connection_priority(conn: &Connection) -> u8 {
    match conn {
        Connection::Usb => 0,
        Connection::Unknown(_) => 1,
        Connection::Network(_) => 2,
    }
}

const USBMUX_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const DEVICE_RPC_TIMEOUT: Duration = Duration::from_secs(15);

#[tauri::command]
pub async fn phones(state: State<'_, Arc<AppState>>) -> CmdResult<Vec<PhoneView>> {
    if state.is_exiting.load(Ordering::SeqCst) {
        return Ok(Vec::new());
    }
    let mut mux = tokio::time::timeout(USBMUX_CONNECT_TIMEOUT, UsbmuxdConnection::default())
        .await
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?;
    let mut devs = tokio::time::timeout(DEVICE_RPC_TIMEOUT, mux.get_devices())
        .await
        .map_err(|_| ApiError::msg("读取设备列表超时，请检查 USB 连接后重试。"))?
        .map_err(|e| ApiError::msg(format!("读取设备列表失败：{e}")))?;

    // 优先 USB 连接再按 UDID 去重，避免同一台手机同时有 Wi-Fi 与 USB 时误选不稳定的 Wi-Fi 通道
    devs.sort_by_key(|d| connection_priority(&d.connection_type));

    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for dev in devs {
        if !seen.insert(dev.udid.clone()) {
            continue;
        }
        let connection = match dev.connection_type {
            Connection::Usb => "USB".to_string(),
            Connection::Network(_) => "Wi-Fi".to_string(),
            Connection::Unknown(_) => "USB".to_string(),
        };
        let provider = dev.to_provider(
            UsbmuxdAddr::from_env_var().unwrap_or_default(),
            "mistakebook-setup",
        );
        let mut name = dev.udid.chars().take(12).collect::<String>();
        let mut ios = String::new();
        let mut paired = false;
        let mut locked = false;

        match tokio::time::timeout(USBMUX_CONNECT_TIMEOUT, LockdownClient::connect(&provider)).await
        {
            Ok(Ok(mut lockdown)) => {
                if let Ok(Ok(pairing)) =
                    tokio::time::timeout(USBMUX_CONNECT_TIMEOUT, provider.get_pairing_file()).await
                {
                    match tokio::time::timeout(DEVICE_RPC_TIMEOUT, lockdown.start_session(&pairing))
                        .await
                    {
                        Ok(Ok(_)) => {
                            paired = true;
                        }
                        Ok(Err(IdeviceError::PasswordProtected)) => {
                            locked = true;
                        }
                        _ => {}
                    }
                }
                if let Ok(Ok(val)) = tokio::time::timeout(
                    USBMUX_CONNECT_TIMEOUT,
                    lockdown.get_value(Some("DeviceName"), None),
                )
                .await
                    && let Some(s) = val.as_string()
                {
                    name = s.to_string();
                }
                if let Ok(Ok(val)) = tokio::time::timeout(
                    USBMUX_CONNECT_TIMEOUT,
                    lockdown.get_value(Some("ProductVersion"), None),
                )
                .await
                    && let Some(s) = val.as_string()
                {
                    ios = s.to_string();
                }
            }
            Ok(Err(IdeviceError::PasswordProtected)) => {
                locked = true;
            }
            _ => {}
        }

        out.push(PhoneView {
            udid: dev.udid,
            name,
            ios,
            connection,
            paired,
            locked,
        });
    }
    Ok(out)
}

#[tauri::command]
pub async fn pair_phone(state: State<'_, Arc<AppState>>, udid: String) -> CmdResult<()> {
    let _op_guard =
        ActiveOperationGuard::try_acquire(state.inner().clone(), ActiveOperation::Pairing)
            .map_err(op_busy_error)?;
    let mut mux = tokio::time::timeout(USBMUX_CONNECT_TIMEOUT, UsbmuxdConnection::default())
        .await
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?;
    let mut devs = tokio::time::timeout(DEVICE_RPC_TIMEOUT, mux.get_devices())
        .await
        .map_err(|_| ApiError::msg("读取设备列表超时，请检查 USB 连接后重试。"))?
        .map_err(|e| ApiError::msg(format!("读取设备列表失败：{e}")))?;
    devs.sort_by_key(|d| connection_priority(&d.connection_type));
    let dev = devs
        .into_iter()
        .find(|d| d.udid == udid)
        .ok_or_else(|| ApiError::msg("未找到选中的 iPhone，请检查数据线连接。"))?;
    let buid = tokio::time::timeout(DEVICE_RPC_TIMEOUT, mux.get_buid())
        .await
        .map_err(|_| ApiError::msg("读取本机配对标识超时，请重试。"))?
        .map_err(|e| ApiError::msg(format!("读取本机配对标识失败：{e}")))?;

    let provider = dev.to_provider(
        UsbmuxdAddr::from_env_var().unwrap_or_default(),
        "mistakebook-setup",
    );
    let mut lockdown = tokio::time::timeout(DEVICE_RPC_TIMEOUT, LockdownClient::connect(&provider))
        .await
        .map_err(|_| ApiError::msg("连接 iPhone 配对服务超时，请解锁屏幕后重试。"))?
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
    tokio::time::timeout(DEVICE_RPC_TIMEOUT, mux.save_pair_record(&dev.udid, bytes))
        .await
        .map_err(|_| ApiError::msg("保存配对记录超时，请重试。"))?
        .map_err(|e| ApiError::msg(format!("保存配对记录失败：{e}")))?;
    Ok(())
}

#[derive(Serialize)]
pub struct AccountView {
    pub signed_in: bool,
    pub apple_id: Option<String>,
}

#[tauri::command]
pub async fn account(state: State<'_, Arc<AppState>>) -> CmdResult<AccountView> {
    let apple_id = state.signed_in_apple_id.read().await.clone();
    Ok(AccountView {
        signed_in: apple_id.is_some(),
        apple_id,
    })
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

#[tauri::command]
pub async fn sign_in(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    apple_id: String,
    password: String,
) -> CmdResult<AccountView> {
    let password = Zeroizing::new(password);
    let email = apple_id.trim().to_string();
    if email.is_empty() || password.is_empty() {
        return Err(ApiError::msg("请输入完整的 Apple ID 与密码。"));
    }

    let _op_guard =
        ActiveOperationGuard::try_acquire(state.inner().clone(), ActiveOperation::SigningIn)
            .map_err(op_busy_error)?;

    let _ = run_anisette_schema_migration_if_needed();
    let settings = load_settings();
    let active_anisette_url = select_healthy_anisette(&settings.anisette_url).await;

    let state_for_2fa = state.inner().clone();
    let app_for_2fa = app.clone();

    let get_2fa = move |params: TwoFactorCallbackParams| {
        let state_inner = state_for_2fa.clone();
        let app_inner = app_for_2fa.clone();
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
            let _ = app_inner.emit(
                "twofa-required",
                TwoFactorEvent {
                    nonce,
                    sms: params.sms,
                    unknown: params.unknown,
                    hint,
                    last_error: params.last_error,
                    numbers: params.numbers,
                },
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

    let had_existing_cache = has_anisette_cache();
    let mut retried_after_cache_reset = false;
    let login_res = loop {
        let storage = KeyringStorage::new(KEYRING_SERVICE.to_string());
        let anisette = match RemoteV3AnisetteProvider::new(
            &active_anisette_url,
            Box::new(storage),
            "0".to_string(),
        ) {
            Ok(p) => p,
            Err(e) => {
                drop(password);
                return Err(ApiError::msg(format!("初始化 Anisette 认证服务失败：{e}")));
            }
        };

        let attempt = AppleAccount::builder(&email)
            .anisette_provider(anisette)
            .login(password.as_str(), get_2fa.clone())
            .await;

        match attempt {
            Ok(acc) => break Ok(acc),
            Err(e) => {
                let err_text = format!("{e}");
                let should_retry = if retried_after_cache_reset {
                    false
                } else {
                    match classify_login_retry_reason(&err_text) {
                        Some(LoginRetryKind::AnisetteDirty) => true,
                        Some(LoginRetryKind::Auth20970) => had_existing_cache,
                        None => false,
                    }
                };
                if should_retry {
                    retried_after_cache_reset = true;
                    log::warn!(
                        "Apple login hit recoverable state error; clearing Anisette cache and retrying once."
                    );
                    let _ = clear_anisette_cache_store();
                    continue;
                }
                break Err(e);
            }
        }
    };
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
                        .map(|ty| !ty.is_empty() && !ty.eq_ignore_ascii_case("free"))
                        .unwrap_or(false);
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

    // 当账户开发证书达上限时弹窗征得用户确认，严禁静默吊销 SideStore/AltStore 等第三方证书
    let state_for_certs = state.inner().clone();
    let app_for_certs = app.clone();
    let max_certs_cb: MaxCertsCallbackBox = Box::new(move |certs: Vec<DevelopmentCertificate>| {
        let state_inner = state_for_certs.clone();
        let app_inner = app_for_certs.clone();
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
            let _ = app_inner.emit(
                "cert-revoke-required",
                CertRevokeEvent {
                    nonce,
                    certs: views,
                },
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

#[tauri::command]
pub async fn submit_2fa(
    state: State<'_, Arc<AppState>>,
    nonce: u64,
    action: String,
    code: Option<String>,
    number_id: Option<u32>,
) -> CmdResult<()> {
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

#[tauri::command]
pub async fn submit_cert_revoke(
    state: State<'_, Arc<AppState>>,
    nonce: u64,
    serials: Option<Vec<String>>,
) -> CmdResult<()> {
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

#[tauri::command]
pub async fn sign_out(state: State<'_, Arc<AppState>>) -> CmdResult<()> {
    let _op_guard =
        ActiveOperationGuard::try_acquire(state.inner().clone(), ActiveOperation::SigningOut)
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

    // 清理系统钥匙串中保存的证书私钥与 Anisette 状态
    let storage = KeyringStorage::new(KEYRING_SERVICE.to_string());
    if let Some(email) = removed_email {
        let mut hasher = Sha256::new();
        hasher.update(email.as_bytes());
        let email_hash = hex::encode(hasher.finalize());
        let _ = storage.delete(&format!("{email_hash}/key"));
    }
    let _ = clear_anisette_cache_store();
    Ok(())
}

#[tauri::command]
pub async fn reset_anisette_cache(state: State<'_, Arc<AppState>>) -> CmdResult<bool> {
    let _op_guard =
        ActiveOperationGuard::try_acquire(state.inner().clone(), ActiveOperation::Clearing)
            .map_err(op_busy_error)?;
    let removed = clear_anisette_cache_store().map_err(ApiError::msg)?;
    Ok(removed > 0)
}

#[tauri::command]
pub async fn latest_release() -> CmdResult<ReleaseInfo> {
    release::latest().await.map_err(ApiError::msg)
}

#[tauri::command]
pub async fn check_updates(
    channel: Option<String>,
    timeout_ms: Option<u64>,
) -> CmdResult<release::DualUpdateCheckResult> {
    release::check_dual_updates(channel, timeout_ms)
        .await
        .map_err(ApiError::msg)
}

#[tauri::command]
pub fn get_settings() -> AppSettings {
    load_settings()
}

#[tauri::command]
pub async fn update_settings(
    state: State<'_, Arc<AppState>>,
    settings: AppSettings,
) -> CmdResult<()> {
    let prev_anisette = normalize_anisette_url_for_compare(&load_settings().anisette_url);
    save_settings(&settings).map_err(ApiError::msg)?;
    let saved = load_settings();
    state
        .minimize_to_tray
        .store(saved.minimize_to_tray, Ordering::SeqCst);
    let next_anisette = normalize_anisette_url_for_compare(&saved.anisette_url);
    if prev_anisette != next_anisette {
        log::info!("Anisette server URL changed; resetting cached Anisette state.");
        let _ = clear_anisette_cache_store();
    }
    release::invalidate_cache().await;
    Ok(())
}

#[tauri::command]
pub fn records() -> Vec<DeviceRecord> {
    load_records()
}

#[tauri::command]
pub fn forget_phone(udid: String) -> CmdResult<()> {
    remove_record(&udid).map_err(ApiError::msg)
}

#[tauri::command]
pub async fn install(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    udid: Option<String>,
    local_ipa: Option<String>,
    source: Option<String>,
    target_tag: Option<String>,
) -> CmdResult<DeviceRecord> {
    let _op_guard =
        ActiveOperationGuard::try_acquire(state.inner().clone(), ActiveOperation::Installing)
            .map_err(op_busy_error)?;

    let task_source = source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("setup")
        .to_string();

    if state.signed_in_apple_id.read().await.is_none() {
        return Err(ApiError::msg("请先在第 2 步登录你的 Apple 账户。"));
    }

    let mut mux = tokio::time::timeout(USBMUX_CONNECT_TIMEOUT, UsbmuxdConnection::default())
        .await
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?;
    let mut devs = tokio::time::timeout(DEVICE_RPC_TIMEOUT, mux.get_devices())
        .await
        .map_err(|_| ApiError::msg("读取设备超时，请检查数据线连接后重试。"))?
        .map_err(|e| ApiError::msg(format!("读取设备失败：{e}")))?;
    devs.sort_by_key(|d| connection_priority(&d.connection_type));

    let dev = match udid {
        Some(ref u) => devs
            .into_iter()
            .find(|d| d.udid == *u)
            .ok_or_else(|| ApiError::msg("未找到选中的 iPhone，请检查数据线连接。"))?,
        None => devs
            .into_iter()
            .next()
            .ok_or_else(|| ApiError::msg("未检测到 iPhone，请连接数据线并解锁屏幕。"))?,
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
    match tokio::time::timeout(USBMUX_CONNECT_TIMEOUT, LockdownClient::connect(&provider)).await {
        Ok(Ok(mut lockdown)) => {
            if let Ok(Ok(pairing)) =
                tokio::time::timeout(USBMUX_CONNECT_TIMEOUT, provider.get_pairing_file()).await
            {
                match tokio::time::timeout(DEVICE_RPC_TIMEOUT, lockdown.start_session(&pairing))
                    .await
                {
                    Ok(Ok(_)) => paired = true,
                    Ok(Err(IdeviceError::PasswordProtected)) => locked = true,
                    _ => {}
                }
            }
            if let Ok(Ok(v)) = tokio::time::timeout(
                USBMUX_CONNECT_TIMEOUT,
                lockdown.get_value(Some("DeviceName"), None),
            )
            .await
                && let Some(s) = v.as_string()
            {
                phone_name = s.to_string();
            }
            if let Ok(Ok(v)) = tokio::time::timeout(
                USBMUX_CONNECT_TIMEOUT,
                lockdown.get_value(Some("ProductVersion"), None),
            )
            .await
                && let Some(s) = v.as_string()
            {
                ios = s.to_string();
            }
        }
        Ok(Err(IdeviceError::PasswordProtected)) => locked = true,
        _ => {}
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

    if let Ok(Ok(mut amfi)) =
        tokio::time::timeout(USBMUX_CONNECT_TIMEOUT, AmfiClient::connect(&provider)).await
        && let Ok(Ok(false)) =
            tokio::time::timeout(DEVICE_RPC_TIMEOUT, amfi.get_developer_mode_status()).await
    {
        let _ = tokio::time::timeout(
            USBMUX_CONNECT_TIMEOUT,
            amfi.reveal_developer_mode_option_in_ui(),
        )
        .await;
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
            let pb = release::download(&app, &rel, &task_source)
                .await
                .map_err(ApiError::msg)?;
            (pb, rel.tag)
        }
    };

    let _ = app.emit(
        "progress",
        serde_json::json!({
            "source": task_source,
            "text": "正在使用个人证书签名并安装「错题本」…",
            "pct": 45
        }),
    );

    let app_for_cb = app.clone();
    let source_for_cb = task_source.clone();
    let progress_cb = move |p: f32| {
        let pct = 45 + (p.clamp(0.0, 1.0) * 53.0) as u32;
        let _ = app_for_cb.emit(
            "progress",
            serde_json::json!({
                "source": source_for_cb,
                "text": format!("正在写入并安装到 iPhone… ({pct}%)"),
                "pct": pct
            }),
        );
        std::future::ready(())
    };

    // 直接持有 OwnedMutexGuard<Option<AuthSession>>，不再 take() + tokio::spawn 回写，彻底杜绝与 sign_out 竞态复活幽灵会话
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
                .install_app(&provider, ipa_path, Some(progress_cb), None),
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
                "签名与安装超时（超过 10 分钟），请检查 USB 数据线与网络后重试。",
            ));
        }
    }

    // 首次 USB 安装完成后，自动通过 House Arrest + AFC 将设备 Pairing File 写入 MistakeBook 沙盒容器
    let _ = app.emit(
        "progress",
        serde_json::json!({
            "source": task_source,
            "text": "正在写入本机续签凭证（Pairing File）到「错题本」沙盒…",
            "pct": 96
        }),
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

    let now = now_unix();
    let valid_days: i64 = if paid_team { 365 } else { 7 };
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
    };
    put_record(record.clone()).map_err(ApiError::msg)?;
    let _ = app.emit(
        "progress",
        serde_json::json!({
            "source": task_source,
            "text": if pairing_injected {
                "「错题本」已安装并写入本机续签凭证，后续可在手机端直接续签！"
            } else {
                "「错题本」已安装到你的 iPhone！"
            },
            "pct": 100
        }),
    );
    Ok(record)
}

#[derive(Serialize)]
pub struct PairingInjectResult {
    pub udid: String,
    pub bundle_id: String,
    pub sandbox_path: String,
}

#[derive(Serialize)]
pub struct PairingExportResult {
    pub udid: String,
    pub path: String,
    pub size: usize,
}

async fn connect_device_for_pairing(
    udid: &str,
) -> CmdResult<(UsbmuxdConnection, idevice::provider::UsbmuxdProvider)> {
    let mut mux = tokio::time::timeout(USBMUX_CONNECT_TIMEOUT, UsbmuxdConnection::default())
        .await
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?;
    let mut devs = tokio::time::timeout(DEVICE_RPC_TIMEOUT, mux.get_devices())
        .await
        .map_err(|_| ApiError::msg("读取设备列表超时，请检查 USB 数据线连接后重试。"))?
        .map_err(|e| ApiError::msg(format!("读取设备列表失败：{e}")))?;
    devs.sort_by_key(|d| connection_priority(&d.connection_type));
    let dev = devs
        .into_iter()
        .find(|d| d.udid == udid)
        .ok_or_else(|| ApiError::msg("未找到选中的 iPhone，请检查 USB 数据线连接并解锁屏幕。"))?;
    let provider = dev.to_provider(
        UsbmuxdAddr::from_env_var().unwrap_or_default(),
        "mistakebook-setup",
    );
    Ok((mux, provider))
}

#[tauri::command]
pub async fn inject_pairing_file(
    state: State<'_, Arc<AppState>>,
    udid: String,
) -> CmdResult<PairingInjectResult> {
    let _op_guard =
        ActiveOperationGuard::try_acquire(state.inner().clone(), ActiveOperation::Pairing)
            .map_err(op_busy_error)?;
    // 读取独立 RwLock 缓存的 team_id 与历史已记录的真实包名，避免 install 持有 state.auth 锁时阻塞本命令
    let preferred_team_id = state.team_id.read().await.clone();
    let saved_bundle_id = load_records()
        .into_iter()
        .find(|r| r.udid == udid)
        .and_then(|r| r.installed_bundle_id);
    let (mut mux, provider) = connect_device_for_pairing(&udid).await?;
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

    // 在单一持久化互斥锁下原子更新 devices.json，持久化真实 CFBundleIdentifier
    let _ = update_record_pairing(&udid, &bundle_id);

    Ok(PairingInjectResult {
        udid,
        bundle_id,
        sandbox_path: pairing::SANDBOX_PAIRING_PATH.to_string(),
    })
}

#[tauri::command]
pub async fn export_pairing_file(
    state: State<'_, Arc<AppState>>,
    udid: String,
    save_path: String,
) -> CmdResult<PairingExportResult> {
    let _op_guard =
        ActiveOperationGuard::try_acquire(state.inner().clone(), ActiveOperation::Pairing)
            .map_err(op_busy_error)?;
    let trimmed_path = save_path.trim();
    if trimmed_path.is_empty() {
        return Err(ApiError::msg("请选择配对文件保存位置。"));
    }
    let (mut mux, provider) = connect_device_for_pairing(&udid).await?;
    let pairing_bytes = Zeroizing::new(
        pairing::build_device_pairing_bytes(&mut mux, &provider, &udid)
            .await
            .map_err(ApiError::msg)?,
    );
    let dest = PathBuf::from(trimmed_path);
    atomic_write_exported_file(&dest, &pairing_bytes)
        .map_err(|e| ApiError::msg(format!("导出配对文件失败：{e}")))?;
    Ok(PairingExportResult {
        udid,
        path: dest.to_string_lossy().to_string(),
        size: pairing_bytes.len(),
    })
}

const PAIRING_CLIPBOARD_CLEAR_SECS: u64 = 60;

#[derive(Serialize)]
pub struct PairingClipboardResult {
    pub udid: String,
    pub clear_after_secs: u64,
}

#[derive(Clone, Serialize)]
struct PairingClipboardClearedEvent {
    udid: String,
    cleared: bool,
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

fn copy_sensitive_text_sync(state: &Arc<AppState>, text: &str) -> Result<(), String> {
    let _sync_guard = state
        .clipboard_sync_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    copy_sensitive_text_sync_unlocked(state, text)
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

fn clear_system_clipboard_if_hash_matches_sync(state: &Arc<AppState>, expected_hash: &str) -> bool {
    let _sync_guard = state
        .clipboard_sync_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    clear_system_clipboard_if_hash_matches_unlocked(state, expected_hash)
}

#[cfg(target_os = "macos")]
async fn copy_sensitive_text_async(
    app: &AppHandle,
    state: Arc<AppState>,
    text: Zeroizing<String>,
) -> Result<(), String> {
    let (tx, rx) = oneshot::channel();
    app.run_on_main_thread(move || {
        let res = copy_sensitive_text_sync(&state, text.as_str());
        let _ = tx.send(res);
    })
    .map_err(|e| format!("调度主线程写入剪贴板失败：{e}"))?;
    rx.await
        .map_err(|_| "主线程剪贴板写入任务异常中断。".to_string())?
}

#[cfg(not(target_os = "macos"))]
async fn copy_sensitive_text_async(
    _app: &AppHandle,
    state: Arc<AppState>,
    text: Zeroizing<String>,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || copy_sensitive_text_sync(&state, text.as_str()))
        .await
        .map_err(|e| format!("复制剪贴板任务异常中断：{e}"))?
}

#[cfg(target_os = "macos")]
async fn clear_clipboard_if_hash_matches_async(
    app: &AppHandle,
    state: Arc<AppState>,
    expected_hash: Zeroizing<String>,
) -> bool {
    let (tx, rx) = oneshot::channel();
    let dispatch = app.run_on_main_thread(move || {
        let cleared = clear_system_clipboard_if_hash_matches_sync(&state, expected_hash.as_str());
        let _ = tx.send(cleared);
    });
    if dispatch.is_err() {
        return false;
    }
    rx.await.unwrap_or(false)
}

#[cfg(not(target_os = "macos"))]
async fn clear_clipboard_if_hash_matches_async(
    _app: &AppHandle,
    state: Arc<AppState>,
    expected_hash: Zeroizing<String>,
) -> bool {
    tokio::task::spawn_blocking(move || {
        clear_system_clipboard_if_hash_matches_sync(&state, expected_hash.as_str())
    })
    .await
    .unwrap_or(false)
}

/// 进程退出前非阻塞中止仍在等待的 2FA / 证书确认弹窗，并释放已登录会话句柄（避免 UI 线程 blocking_lock 死锁）。
pub fn abort_pending_interactive_requests_on_exit(state: &Arc<AppState>) {
    if let Ok(mut guard) = state.twofa_tx.try_lock()
        && let Some((_, tx)) = guard.take()
    {
        let _ = tx.send(TwoFactorCallbackResponse::Abort);
    }
    if let Ok(mut guard) = state.cert_revoke_tx.try_lock()
        && let Some((_, tx)) = guard.take()
    {
        let _ = tx.send(None);
    }
    if let Ok(mut guard) = state.auth.try_lock() {
        *guard = None;
    }
}

/// 进程退出（托盘「完全退出」或 `RunEvent::Exit`）前在全局剪贴板同步互斥锁内清空尚未过期的敏感配对内容，
/// 并在 Linux 上释放持有的 Clipboard 实例避免退出卡顿。
pub fn clear_pending_pairing_clipboard_on_exit(state: &Arc<AppState>) {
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

/// 在 Rust 侧通过全局剪贴板互斥锁原子完成「写入剪贴板 + 记录递增 nonce 与 SHA-256 哈希」，
/// 60 秒后在同一互斥锁保护下核对 nonce 与剪贴板内容未被用户覆写时自动清空，彻底消除 TOCTOU 竞态。
#[tauri::command]
pub async fn copy_pairing_scheme_url(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    udid: String,
) -> CmdResult<PairingClipboardResult> {
    let _op_guard =
        ActiveOperationGuard::try_acquire(state.inner().clone(), ActiveOperation::Pairing)
            .map_err(op_busy_error)?;
    let (mut mux, provider) = connect_device_for_pairing(&udid).await?;
    let pairing_bytes = Zeroizing::new(
        pairing::build_device_pairing_bytes(&mut mux, &provider, &udid)
            .await
            .map_err(ApiError::msg)?,
    );
    let url = Zeroizing::new(pairing::build_pairing_scheme_url(&pairing_bytes));
    let expected_hash = Zeroizing::new(sha256_text_hex(url.as_str()));

    let state_arc = state.inner().clone();
    let generation = {
        // 全局互斥串行化：在同一把锁内原子执行 OS 剪贴板写入与 nonce/hash 记录
        let _clip_guard = state_arc.clipboard_op_lock.lock().await;
        copy_sensitive_text_async(&app, state_arc.clone(), url)
            .await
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
    let app_bg = app.clone();
    let udid_bg = udid.clone();

    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(PAIRING_CLIPBOARD_CLEAR_SECS)).await;
        // 清理路径同样获取全局剪贴板互斥锁，避免与新一次复制或退出清理并发冲突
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
                    clear_clipboard_if_hash_matches_async(&app_bg, state_bg.clone(), hash_for_clear)
                        .await
                }
                _ => false,
            }
        };
        if cleared {
            let _ = app_bg.emit(
                "pairing-clipboard-cleared",
                PairingClipboardClearedEvent {
                    udid: udid_bg,
                    cleared: true,
                },
            );
        }
    });

    Ok(PairingClipboardResult {
        udid,
        clear_after_secs: PAIRING_CLIPBOARD_CLEAR_SECS,
    })
}

#[cfg(test)]
mod clipboard_tests {
    use super::{sha256_text_hex, should_clear_clipboard_for_hash};

    #[test]
    fn clipboard_clear_guard_matches_exact_payload_only() {
        let secret_url = "mistakebook://pairing?enc=deflate&data=abc123";
        let expected_hash = sha256_text_hex(secret_url);
        assert!(should_clear_clipboard_for_hash(secret_url, &expected_hash));
        assert!(!should_clear_clipboard_for_hash(
            "user copied something else",
            &expected_hash
        ));
        assert!(!should_clear_clipboard_for_hash("", &expected_hash));
    }
}

#[cfg(test)]
mod login_retry_tests {
    use super::{LoginRetryKind, classify_login_retry_reason};

    #[test]
    fn classifies_anisette_and_20970_without_retrying_lockout_or_bad_password() {
        assert_eq!(
            classify_login_retry_reason("Auth error -22410 provisioning failed"),
            Some(LoginRetryKind::AnisetteDirty)
        );
        assert_eq!(
            classify_login_retry_reason("Anisette -22421 error"),
            Some(LoginRetryKind::AnisetteDirty)
        );
        assert_eq!(
            classify_login_retry_reason("GrandSlam error -> Auth error -20970"),
            Some(LoginRetryKind::Auth20970)
        );
        assert_eq!(
            classify_login_retry_reason("Auth error -20209 locked"),
            None
        );
        assert_eq!(
            classify_login_retry_reason("Auth error -22406 wrong password"),
            None
        );
        assert_eq!(classify_login_retry_reason("已取消双重认证"), None);
        assert_eq!(classify_login_retry_reason("request timed out"), None);
    }
}
