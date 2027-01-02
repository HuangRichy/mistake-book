use crate::storage::KeychainBridgeStorage;
use isideload::anisette::remote_v3::{
    ANISETTE_STATE_KEY, DEFAULT_ANISETTE_V3_URL, RemoteV3AnisetteProvider,
};
use isideload::auth::apple_account::{
    AppleAccount, TrustedNumber, TwoFactorCallbackParams, TwoFactorCallbackResponse,
};
use isideload::dev::developer_session::DeveloperSession;
use isideload::dev::teams::TeamsApi;
use isideload::sideload::builder::{
    ExtensionsBehavior, ExtensionsBehaviorSelection, MaxCertsBehavior,
};
use isideload::sideload::sideloader::Sideloader;
use isideload::sideload::{SideloaderBuilder, TeamSelection};
use isideload::util::callbacks::{ExtensionsBehaviorCallbackBox, MaxCertsCallbackBox};
use isideload::util::storage::SideloadingStorage;
use rootcause::prelude::report;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::Duration;
use tokio::sync::{Mutex, RwLock, oneshot};
use zeroize::Zeroizing;

pub const DEFAULT_ANISETTE_NODES: &[&str] = &[
    DEFAULT_ANISETTE_V3_URL,
    "https://ani.sidestore.io",
    "https://anisette.nabzclan.vip",
];

pub const CURRENT_ANISETTE_CACHE_SCHEMA: u32 = 2;
pub const ANISETTE_CACHE_SCHEMA_KEY: &str = "mb_anisette_cache_schema";
pub const LAST_ANISETTE_URL_KEY: &str = "mb_last_anisette_url";

pub const ANISETTE_CACHE_KEYS: &[&str] = &[
    "anisette_state", // isideload 0.5.x
    "ani_state",      // isideload 0.6.x
    "ani_state_2",    // isideload 1.0.0-1.0.1
    "ani_state_3",    // isideload 1.0.2+
    ANISETTE_STATE_KEY,
];

pub const ANISETTE_CACHE_FILES: &[&str] = &[
    "adi.pb",
    "anisette_state",
    "ani_state",
    "ani_state_2",
    "ani_state_3",
    ANISETTE_STATE_KEY,
];

const TWOFA_TIMEOUT_SECS: u64 = 300;
const ANISETTE_PROBE_TIMEOUT_SECS: u64 = 8;
pub const APPLE_API_TIMEOUT: Duration = Duration::from_secs(40);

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

fn unique_static_strs(items: &[&'static str]) -> Vec<&'static str> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for &item in items {
        if seen.insert(item) {
            out.push(item);
        }
    }
    out
}

fn is_regular_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.file_type().is_file())
}

pub fn has_anisette_cache_with_storage(
    storage: &dyn SideloadingStorage,
    cache_roots: &[&Path],
) -> bool {
    for key in unique_static_strs(ANISETTE_CACHE_KEYS) {
        if storage.retrieve(key).ok().flatten().is_some() {
            return true;
        }
    }
    for root in cache_roots {
        for name in unique_static_strs(ANISETTE_CACHE_FILES) {
            if is_regular_file(&root.join(name)) {
                return true;
            }
        }
    }
    false
}

pub fn reset_anisette_cache_with_storage(
    storage: &dyn SideloadingStorage,
    cache_roots: &[&Path],
) -> Result<usize, String> {
    let mut removed = 0usize;
    let mut first_err: Option<String> = None;

    for key in unique_static_strs(ANISETTE_CACHE_KEYS) {
        match storage.delete(key) {
            Ok(true) => removed += 1,
            Ok(false) => {}
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(format!("清理钥匙串缓存键 {key} 失败：{e}"));
                }
            }
        }
    }
    let _ = storage.delete(LAST_ANISETTE_URL_KEY);

    for root in cache_roots {
        for name in unique_static_strs(ANISETTE_CACHE_FILES) {
            let candidate = root.join(name);
            if is_regular_file(&candidate) {
                match std::fs::remove_file(&candidate) {
                    Ok(()) => removed += 1,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => {
                        if first_err.is_none() {
                            first_err = Some(format!("清理缓存文件 {name} 失败：{e}"));
                        }
                    }
                }
            }
        }
    }

    if let Some(err) = first_err {
        Err(err)
    } else {
        Ok(removed)
    }
}

pub fn reset_anisette_cache() -> Result<usize, String> {
    let storage = KeychainBridgeStorage::new();
    reset_anisette_cache_with_storage(&storage, &[])
}

pub fn ensure_anisette_cache_schema_migrated_with_storage(
    storage: &dyn SideloadingStorage,
    cache_roots: &[&Path],
) -> Result<bool, String> {
    let current_schema = storage
        .retrieve(ANISETTE_CACHE_SCHEMA_KEY)
        .ok()
        .flatten()
        .and_then(|raw| raw.trim().parse::<u32>().ok())
        .unwrap_or(0);
    if current_schema >= CURRENT_ANISETTE_CACHE_SCHEMA {
        return Ok(false);
    }

    let has_cache = has_anisette_cache_with_storage(storage, cache_roots);
    if has_cache {
        let _ = reset_anisette_cache_with_storage(storage, cache_roots)?;
    }
    storage
        .store(
            ANISETTE_CACHE_SCHEMA_KEY,
            &CURRENT_ANISETTE_CACHE_SCHEMA.to_string(),
        )
        .map_err(|e| format!("写入 Anisette 缓存版本标记失败：{e}"))?;
    Ok(has_cache)
}

pub fn ensure_anisette_cache_schema_migrated() -> bool {
    let storage = KeychainBridgeStorage::new();
    ensure_anisette_cache_schema_migrated_with_storage(&storage, &[]).unwrap_or(false)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActiveAuthOp {
    SigningIn,
    SigningOut,
    Preparing,
    Installing,
    Clearing,
}

pub struct AuthSession {
    pub apple_id: String,
    pub team_id: Option<String>,
    pub team_name: Option<String>,
    pub paid_team: bool,
    pub sideloader: Sideloader<MaxCertsCallbackBox, ExtensionsBehaviorCallbackBox>,
}

pub struct SignerState {
    pub auth: Arc<Mutex<Option<AuthSession>>>,
    pub signed_in_apple_id: RwLock<Option<String>>,
    pub team_name: RwLock<Option<String>>,
    pub paid_team: RwLock<bool>,
    pub active_op: StdMutex<Option<ActiveAuthOp>>,
    pub twofa_tx: Mutex<Option<(u64, oneshot::Sender<TwoFactorCallbackResponse>)>>,
    pub twofa_nonce: AtomicU64,
}

impl SignerState {
    fn new() -> Self {
        Self {
            auth: Arc::new(Mutex::new(None)),
            signed_in_apple_id: RwLock::new(None),
            team_name: RwLock::new(None),
            paid_team: RwLock::new(false),
            active_op: StdMutex::new(None),
            twofa_tx: Mutex::new(None),
            twofa_nonce: AtomicU64::new(1),
        }
    }
}

pub static SIGNER_STATE: LazyLock<Arc<SignerState>> =
    LazyLock::new(|| Arc::new(SignerState::new()));

pub struct OpGuard {
    expected: ActiveAuthOp,
}

impl OpGuard {
    pub fn try_acquire(op: ActiveAuthOp) -> Result<Self, String> {
        let mut guard = SIGNER_STATE
            .active_op
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(current) = *guard {
            let msg = match current {
                ActiveAuthOp::SigningIn => "正在登录 Apple 账号中，请完成或取消当前验证后再试。",
                ActiveAuthOp::SigningOut => "正在退出 Apple 账号中，请稍后再试。",
                ActiveAuthOp::Preparing => "正在准备离线续签或更新包，请等待当前任务完成。",
                ActiveAuthOp::Installing => "正在向本机覆盖安装，请等待完成。",
                ActiveAuthOp::Clearing => "正在清理暂存包缓存，请稍后再试。",
            };
            return Err(msg.into());
        }
        *guard = Some(op);
        Ok(Self { expected: op })
    }
}

impl Drop for OpGuard {
    fn drop(&mut self) {
        let mut guard = SIGNER_STATE
            .active_op
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if *guard == Some(self.expected) {
            *guard = None;
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    pub signed_in: bool,
    pub apple_id: Option<String>,
    pub team_name: Option<String>,
    pub paid_team: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TwoFactorPromptEvent {
    pub nonce: u64,
    pub sms: bool,
    pub unknown: bool,
    pub hint: String,
    pub last_error: Option<String>,
    pub numbers: Vec<TrustedNumber>,
}

/// 剥离 `error-stack` 附带的文件路径行（如 `/Users/runner/.cargo/...`）与树形符号（`●`/`├`/`╰`/`│`），
/// 仅保留可读的错误摘要。
pub fn strip_error_stack_noise(raw: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // 剥离 error-stack 树形前缀与空白
        let cleaned = trimmed
            .trim_start_matches(|c: char| {
                matches!(c, '●' | '├' | '╰' | '│' | '─' | '▶' | '•' | ' ')
            })
            .trim();
        if cleaned.is_empty() {
            continue;
        }
        // 过滤源文件路径与行号（如 `at /Users/runner/.cargo/registry/src/.../foo.rs:123:45`）
        if cleaned.starts_with("at ")
            || cleaned.contains("/.cargo/")
            || cleaned.contains("/Users/runner/")
            || cleaned.contains("\\.cargo\\")
            || (cleaned.contains(".rs:") && cleaned.contains('/'))
        {
            continue;
        }
        if !parts.iter().any(|p| p == cleaned) {
            parts.push(cleaned.to_string());
        }
    }
    if parts.is_empty() {
        raw.trim().to_string()
    } else {
        parts.join("；")
    }
}

pub fn humanize_apple_error(raw: &str) -> String {
    let cleaned = strip_error_stack_noise(raw);
    let lower = cleaned.to_ascii_lowercase();
    if lower.contains("maximum number of installed apps")
        || lower.contains("3 active")
        || lower.contains("max installed apps")
    {
        return "免费 Apple ID 最多同时激活 3 个自签名应用，请先卸载一个旧的自签名应用后再试。"
            .into();
    }
    if lower.contains("maximum number of registered app ids")
        || lower.contains("10 app ids")
        || lower.contains("maximum of 10 app id")
        || lower.contains("limit of 10")
        || (lower.contains("9401") && lower.contains("app id"))
    {
        return "免费 Apple ID 每 7 天最多注册 10 个 App ID，本周额度已用完，请稍后重试。".into();
    }
    if lower.contains("7460") || lower.contains("maximum number of certificates") {
        return "该 Apple ID 的个人开发证书已达上限（最多 2 个）。为避免误吊销 SideStore/AltStore 等其他工具证书，请前往桌面端安装助手或苹果开发者后台管理旧证书后重试。".into();
    }
    if lower.contains("-20209") || lower.contains("account has been locked") {
        return "Apple 账号已被临时锁定，请前往 iforgot.apple.com 解锁后再试，切勿短时间重复尝试。"
            .into();
    }
    if lower.contains("-20970")
        || lower.contains("-22406")
        || lower.contains("bad credentials")
        || lower.contains("your apple id or password was incorrect")
    {
        return "账号或密码有误，请核对主 Apple ID 邮箱（不含多余空格）并确认输入的是主密码而非 App 专用密码；若仍报错，可在「高级」中重置 Apple 登录缓存后再试。".into();
    }
    if lower.contains("-22410") || lower.contains("-22421") || lower.contains("-20101") {
        return "Anisette 验证服务异常，请在「高级」中点击「重置 Apple 登录缓存」或切换 Anisette 节点后重试。".into();
    }
    if lower.contains("terms") && (lower.contains("agreement") || lower.contains("accept")) {
        return "请先在浏览器登录 developer.apple.com 同意最新的 Apple 开发者协议后再试。".into();
    }
    if lower.contains("timed out") || lower.contains("timeout") {
        return format!("网络请求超时，请检查网络或切换 Anisette 节点后重试。（详情：{cleaned}）");
    }
    cleaned
}

pub fn validate_anisette_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_ANISETTE_V3_URL.to_string());
    }
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| "Anisette 服务器地址格式无效，请填写完整的 https:// 网址。".to_string())?;
    if parsed.host_str().is_none() {
        return Err("Anisette 服务器地址缺少有效主机名。".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Anisette 服务器地址不允许包含账号或密码。".into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Anisette 服务器地址不允许携带查询参数（?）或锚点（#）。".into());
    }
    let is_local = matches!(
        parsed.host_str(),
        Some("localhost") | Some("127.0.0.1") | Some("[::1]") | Some("::1")
    );
    match parsed.scheme() {
        "https" => Ok(trimmed.trim_end_matches('/').to_string()),
        "http" if is_local => Ok(trimmed.trim_end_matches('/').to_string()),
        _ => Err(
            "Anisette 服务器地址必须使用 https://（仅本地 localhost / 127.0.0.1 允许 http://）。"
                .into(),
        ),
    }
}

fn is_valid_anisette_probe_json(val: &serde_json::Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.is_empty() {
        return false;
    }
    // Anisette v3 nodes respond to GET / with either client_info / version metadata or Anisette header fields.
    obj.contains_key("client_info")
        || obj.contains_key("X-Apple-I-MD")
        || obj.contains_key("X-Apple-I-MD-M")
        || obj.contains_key("X-Apple-I-Client-Time")
        || obj.contains_key("version")
        || obj.contains_key("name")
}

const MAX_ANISETTE_PROBE_BYTES: usize = 64 * 1024;

async fn probe_single_anisette_node(client: &reqwest::Client, url: &str) -> bool {
    let Ok(mut resp) = client.get(url).send().await else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    if let Some(len) = resp.content_length()
        && len > MAX_ANISETTE_PROBE_BYTES as u64
    {
        return false;
    }
    let mut body = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        if body.len().saturating_add(chunk.len()) > MAX_ANISETTE_PROBE_BYTES {
            return false;
        }
        body.extend_from_slice(&chunk);
    }
    let Ok(json) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return false;
    };
    is_valid_anisette_probe_json(&json)
}

pub async fn select_healthy_anisette(configured: Option<&str>) -> String {
    let custom_url = configured
        .and_then(|raw| validate_anisette_url(raw).ok())
        .filter(|u| !u.is_empty());

    let mut default_candidates = Vec::new();
    for &node in DEFAULT_ANISETTE_NODES {
        let norm = node.trim_end_matches('/');
        if custom_url
            .as_deref()
            .is_none_or(|custom| !custom.eq_ignore_ascii_case(norm))
        {
            default_candidates.push(norm.to_string());
        }
    }

    let fallback = custom_url
        .clone()
        .or_else(|| default_candidates.first().cloned())
        .unwrap_or_else(|| DEFAULT_ANISETTE_V3_URL.to_string());

    let client = match reqwest::Client::builder()
        .user_agent(concat!("MistakeBookSigner/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(ANISETTE_PROBE_TIMEOUT_SECS))
        .timeout(Duration::from_secs(ANISETTE_PROBE_TIMEOUT_SECS))
        .build()
    {
        Ok(c) => c,
        Err(_) => return fallback,
    };

    // 优先顺序探测用户自定义 Anisette 节点，健康即立即返回，避免竞态切到第三方节点
    if let Some(ref custom) = custom_url
        && probe_single_anisette_node(&client, custom).await
    {
        return custom.clone();
    }

    let mut probes = tokio::task::JoinSet::new();
    for url in default_candidates {
        let client_clone = client.clone();
        probes.spawn(async move {
            if probe_single_anisette_node(&client_clone, &url).await {
                Some(url)
            } else {
                None
            }
        });
    }

    while let Some(res) = probes.join_next().await {
        if let Ok(Some(healthy_url)) = res {
            probes.abort_all();
            return healthy_url;
        }
    }

    fallback
}

pub async fn apple_sign_in<F>(
    apple_id: String,
    password: Zeroizing<String>,
    anisette_url: Option<String>,
    on_twofa: F,
) -> Result<AccountStatus, String>
where
    F: Fn(TwoFactorPromptEvent) + Send + Sync + 'static,
{
    let email = apple_id.trim().to_ascii_lowercase();
    if email.is_empty() || password.is_empty() {
        return Err("请输入完整的 Apple ID 与密码。".into());
    }

    let validated_anisette = match anisette_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(validate_anisette_url(raw)?),
        None => None,
    };

    let _guard = OpGuard::try_acquire(ActiveAuthOp::SigningIn)?;
    let _ = ensure_anisette_cache_schema_migrated();

    let active_anisette = select_healthy_anisette(validated_anisette.as_deref()).await;
    let storage_for_meta = KeychainBridgeStorage::new();
    let prev_anisette = storage_for_meta
        .retrieve(LAST_ANISETTE_URL_KEY)
        .ok()
        .flatten()
        .map(|s| normalize_anisette_url_for_compare(&s));
    let next_anisette_norm = normalize_anisette_url_for_compare(&active_anisette);
    if let Some(prev) = prev_anisette
        && prev != next_anisette_norm
    {
        let _ = reset_anisette_cache();
    }
    let _ = storage_for_meta.store(LAST_ANISETTE_URL_KEY, &active_anisette);

    let on_twofa = Arc::new(on_twofa);
    let get_2fa = move |params: TwoFactorCallbackParams| {
        let on_twofa = on_twofa.clone();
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

            let nonce = SIGNER_STATE.twofa_nonce.fetch_add(1, Ordering::SeqCst);
            let (tx, rx) = oneshot::channel::<TwoFactorCallbackResponse>();
            *SIGNER_STATE.twofa_tx.lock().await = Some((nonce, tx));

            on_twofa(TwoFactorPromptEvent {
                nonce,
                sms: params.sms,
                unknown: params.unknown,
                hint,
                last_error: params.last_error,
                numbers: params.numbers,
            });

            match tokio::time::timeout(Duration::from_secs(TWOFA_TIMEOUT_SECS), rx).await {
                Ok(Ok(resp)) => Ok(resp),
                Ok(Err(_)) => Err(report!("已取消双重认证")),
                Err(_) => {
                    let mut tx_guard = SIGNER_STATE.twofa_tx.lock().await;
                    if matches!(tx_guard.as_ref(), Some((n, _)) if *n == nonce) {
                        tx_guard.take();
                    }
                    Err(report!("等待双重认证验证码超时（5 分钟），请重新登录"))
                }
            }
        }
    };

    let had_existing_cache = has_anisette_cache_with_storage(&storage_for_meta, &[]);
    let mut retried_after_cache_reset = false;
    let login_res = loop {
        let anisette = match RemoteV3AnisetteProvider::new(
            &active_anisette,
            Box::new(KeychainBridgeStorage::new()),
            "0".to_string(),
        ) {
            Ok(p) => p,
            Err(e) => {
                drop(password);
                return Err(humanize_apple_error(&format!(
                    "初始化 Anisette v3 服务失败：{e}"
                )));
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
                    let _ = reset_anisette_cache();
                    let _ = storage_for_meta.store(LAST_ANISETTE_URL_KEY, &active_anisette);
                    continue;
                }
                break Err(e);
            }
        }
    };
    // 登录请求结束后立即擦除并释放内存中的明文密码，缩短驻留窗口
    drop(password);

    let mut account =
        login_res.map_err(|e| humanize_apple_error(&format!("Apple 账户登录失败：{e}")))?;

    let mut dev_session = tokio::time::timeout(
        APPLE_API_TIMEOUT,
        DeveloperSession::from_account(&mut account),
    )
    .await
    .map_err(|_| "获取 Apple 开发者会话超时，请检查网络连接后重试。".to_string())?
    .map_err(|e| humanize_apple_error(&format!("获取 Apple 开发者会话失败：{e}")))?;

    let (team_id, team_name, paid_team) =
        match tokio::time::timeout(APPLE_API_TIMEOUT, dev_session.list_teams()).await {
            Ok(Ok(teams)) => {
                if let Some(first) = teams.first() {
                    let is_paid = first
                        .r#type
                        .as_deref()
                        .map(|ty| !ty.is_empty() && !ty.eq_ignore_ascii_case("free"))
                        .unwrap_or(false);
                    (
                        Some(first.team_id.clone()),
                        first
                            .name
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        is_paid,
                    )
                } else {
                    (None, None, false)
                }
            }
            Ok(Err(_)) | Err(_) => (None, None, false),
        };

    // 默认绝不静默吊销第三方（如 SideStore/AltStore）开发证书；
    // 当应用保留扩展（含错题本自身扩展 / Live Activity）时使用 ExtensionsBehavior::RegisterAll 独立注册扩展 App ID，
    // 剔除扩展场景已在流式解压阶段移除 PlugIns/Watch/Extensions 目录。
    let sideloader = SideloaderBuilder::<MaxCertsCallbackBox, ExtensionsBehaviorCallbackBox>::new(
        dev_session,
        email.clone(),
    )
    .team_selection(TeamSelection::First)
    .max_certs_behavior(MaxCertsBehavior::Error)
    .extensions_behavior(ExtensionsBehaviorSelection::Fixed(
        ExtensionsBehavior::RegisterAll,
    ))
    .storage(Box::new(KeychainBridgeStorage::new()))
    .machine_name("MistakeBook iOS".to_string())
    .delete_app_after_install(false)
    .build();

    *SIGNER_STATE.auth.lock().await = Some(AuthSession {
        apple_id: email.clone(),
        team_id,
        team_name: team_name.clone(),
        paid_team,
        sideloader,
    });
    *SIGNER_STATE.signed_in_apple_id.write().await = Some(email.clone());
    *SIGNER_STATE.team_name.write().await = team_name.clone();
    *SIGNER_STATE.paid_team.write().await = paid_team;

    Ok(AccountStatus {
        signed_in: true,
        apple_id: Some(email),
        team_name,
        paid_team,
    })
}

pub async fn submit_2fa(
    nonce: u64,
    action: &str,
    code: Option<String>,
    number_id: Option<u32>,
) -> Result<(), String> {
    let mut guard = SIGNER_STATE.twofa_tx.lock().await;
    match guard.as_ref() {
        Some((expected, _)) if *expected == nonce => {}
        Some(_) => return Err("该验证码弹窗已过期，请使用最新弹出的验证窗口。".into()),
        None => return Err("当前没有等待中的双重认证请求。".into()),
    }
    let (_, tx) = guard.take().unwrap();
    drop(guard);

    let resp = match action {
        "resend" => TwoFactorCallbackResponse::ResendCode,
        "devices" => TwoFactorCallbackResponse::SendToDevices,
        "sms" => TwoFactorCallbackResponse::SendSms(number_id.unwrap_or(1)),
        "cancel" => TwoFactorCallbackResponse::Abort,
        _ => TwoFactorCallbackResponse::SubmitCode(code.unwrap_or_default().trim().to_string()),
    };
    let _ = tx.send(resp);
    Ok(())
}

pub async fn sign_out() -> Result<(), String> {
    let _guard = OpGuard::try_acquire(ActiveAuthOp::SigningOut)?;

    let removed_email = SIGNER_STATE.signed_in_apple_id.write().await.take();
    *SIGNER_STATE.team_name.write().await = None;
    *SIGNER_STATE.paid_team.write().await = false;
    *SIGNER_STATE.auth.lock().await = None;
    if let Some((_, tx)) = SIGNER_STATE.twofa_tx.lock().await.take() {
        let _ = tx.send(TwoFactorCallbackResponse::Abort);
    }

    let storage = KeychainBridgeStorage::new();
    if let Some(email) = removed_email {
        let mut hasher = Sha256::new();
        hasher.update(email.as_bytes());
        let email_hash = hex::encode(hasher.finalize());
        let _ = storage.delete(&format!("{email_hash}/key"));
    }
    let _ = reset_anisette_cache();
    Ok(())
}

pub async fn get_account_status() -> AccountStatus {
    let apple_id = SIGNER_STATE.signed_in_apple_id.read().await.clone();
    let team_name = SIGNER_STATE.team_name.read().await.clone();
    let paid_team = *SIGNER_STATE.paid_team.read().await;
    AccountStatus {
        signed_in: apple_id.is_some(),
        apple_id,
        team_name,
        paid_team,
    }
}

#[cfg(test)]
mod tests {
    use super::{humanize_apple_error, strip_error_stack_noise};

    #[test]
    fn strips_error_stack_paths_and_tree_glyphs() {
        let raw = "Apple 账户登录失败：GSA auth failed\n\
            ├ at /Users/runner/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/isideload-0.6.0/src/auth/gsa.rs:212:18\n\
            ● inner error detail\n\
            ╰ at /Users/runner/.cargo/registry/src/foo.rs:10:5";
        let cleaned = strip_error_stack_noise(raw);
        assert!(!cleaned.contains("/Users/runner/"));
        assert!(!cleaned.contains(".cargo"));
        assert!(!cleaned.contains('├'));
        assert!(!cleaned.contains('╰'));
        assert!(!cleaned.contains('●'));
        assert!(cleaned.contains("GSA auth failed"));
        assert!(cleaned.contains("inner error detail"));
    }

    #[test]
    fn translates_common_apple_gsa_error_codes() {
        assert!(humanize_apple_error("Auth error -20970").contains("主密码而非 App 专用密码"));
        assert!(humanize_apple_error("Auth error -22406").contains("主密码而非 App 专用密码"));
        assert!(humanize_apple_error("Auth error -20209").contains("iforgot.apple.com"));
        assert!(humanize_apple_error("Auth error -22421").contains("Anisette"));
        assert!(humanize_apple_error("Auth error -20101").contains("Anisette"));
    }

    #[test]
    fn validate_anisette_url_rejects_query_fragment_and_userinfo() {
        use super::validate_anisette_url;
        assert!(validate_anisette_url("https://ani.example.com").is_ok());
        assert!(validate_anisette_url("http://localhost:6969").is_ok());
        assert!(validate_anisette_url("https://ani.example.com/?token=secret").is_err());
        assert!(validate_anisette_url("https://ani.example.com/#frag").is_err());
        assert!(validate_anisette_url("https://user:pass@ani.example.com").is_err());
        assert!(validate_anisette_url("http://ani.example.com").is_err());
    }

    #[test]
    fn reset_anisette_cache_clears_legacy_and_current_only() {
        use super::{has_anisette_cache_with_storage, reset_anisette_cache_with_storage};
        use isideload::util::storage::{InMemoryStorage, SideloadingStorage};

        let base = std::env::temp_dir().join(format!("mb-ios-ani-reset-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let storage = InMemoryStorage::new();
        for key in ["anisette_state", "ani_state", "ani_state_2", "ani_state_3"] {
            storage.store(key, "stale").unwrap();
        }
        storage.store("abc123/key", "keep-cert-key").unwrap();
        std::fs::write(base.join("adi.pb"), b"old-adi").unwrap();
        let pairing = base.join("pairingFile.plist");
        std::fs::write(&pairing, b"<plist/>").unwrap();

        assert!(has_anisette_cache_with_storage(&storage, &[base.as_path()]));
        let removed = reset_anisette_cache_with_storage(&storage, &[base.as_path()]).unwrap();
        assert!(removed >= 5);
        assert!(!has_anisette_cache_with_storage(
            &storage,
            &[base.as_path()]
        ));
        assert_eq!(
            storage.retrieve("abc123/key").unwrap().as_deref(),
            Some("keep-cert-key")
        );
        assert!(pairing.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn anisette_cache_schema_migration_runs_once() {
        use super::{
            ANISETTE_CACHE_SCHEMA_KEY, CURRENT_ANISETTE_CACHE_SCHEMA,
            ensure_anisette_cache_schema_migrated_with_storage, has_anisette_cache_with_storage,
        };
        use isideload::util::storage::{InMemoryStorage, SideloadingStorage};

        let storage = InMemoryStorage::new();
        storage.store("anisette_state", "legacy").unwrap();

        assert!(ensure_anisette_cache_schema_migrated_with_storage(&storage, &[]).unwrap());
        assert!(!has_anisette_cache_with_storage(&storage, &[]));
        assert_eq!(
            storage
                .retrieve(ANISETTE_CACHE_SCHEMA_KEY)
                .unwrap()
                .as_deref(),
            Some(CURRENT_ANISETTE_CACHE_SCHEMA.to_string().as_str())
        );

        storage.store("ani_state_3", "fresh").unwrap();
        assert!(!ensure_anisette_cache_schema_migrated_with_storage(&storage, &[]).unwrap());
        assert_eq!(
            storage.retrieve("ani_state_3").unwrap().as_deref(),
            Some("fresh")
        );
    }

    #[test]
    fn classifies_anisette_and_20970_without_retrying_lockout_or_bad_password() {
        use super::{LoginRetryKind, classify_login_retry_reason};
        assert_eq!(
            classify_login_retry_reason("Auth error -22410 provisioning failed"),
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
        assert_eq!(classify_login_retry_reason("Auth error -22406 bad"), None);
        assert_eq!(classify_login_retry_reason("已取消双重认证"), None);
        assert_eq!(classify_login_retry_reason("timed out"), None);
    }
}
