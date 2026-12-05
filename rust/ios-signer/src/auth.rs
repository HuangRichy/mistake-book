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

const TWOFA_TIMEOUT_SECS: u64 = 300;
const ANISETTE_PROBE_TIMEOUT_SECS: u64 = 8;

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

pub fn humanize_apple_error(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("maximum number of installed apps")
        || lower.contains("3 active")
        || lower.contains("max installed apps")
    {
        return "免费 Apple ID 最多同时激活 3 个自签名应用，请先卸载一个旧的自签名应用后再试。".into();
    }
    if lower.contains("maximum number of registered app ids")
        || lower.contains("10 app ids")
        || lower.contains("limit of 10")
    {
        return "免费 Apple ID 每 7 天最多注册 10 个 App ID，本周额度已用完，请稍后重试。".into();
    }
    if lower.contains("7460") || lower.contains("maximum number of certificates") {
        return "该 Apple ID 的个人开发证书已达上限（最多 2 个）。为避免误吊销 SideStore/AltStore 等其他工具证书，请前往桌面端安装助手或苹果开发者后台管理旧证书后重试。".into();
    }
    if lower.contains("bad credentials")
        || lower.contains("your apple id or password was incorrect")
        || lower.contains("-20101")
        || lower.contains("-22406")
    {
        return "Apple ID 或密码不正确，请核对后重试。".into();
    }
    if lower.contains("account has been locked") || lower.contains("-20209") {
        return "该 Apple ID 已被苹果临时锁定，请前往 iforgot.apple.com 解锁后再登录。".into();
    }
    if lower.contains("terms") && (lower.contains("agreement") || lower.contains("accept")) {
        return "请先在浏览器登录 developer.apple.com 同意最新的 Apple 开发者协议后再试。".into();
    }
    if lower.contains("timed out") || lower.contains("timeout") {
        return format!("网络请求超时，请检查网络或切换 Anisette 节点后重试。（详情：{raw}）");
    }
    raw.to_string()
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
    let is_local = matches!(
        parsed.host_str(),
        Some("localhost") | Some("127.0.0.1") | Some("[::1]") | Some("::1")
    );
    match parsed.scheme() {
        "https" => Ok(trimmed.trim_end_matches('/').to_string()),
        "http" if is_local => Ok(trimmed.trim_end_matches('/').to_string()),
        _ => Err("Anisette 服务器地址必须使用 https://（仅本地 localhost / 127.0.0.1 允许 http://）。".into()),
    }
}

pub async fn select_healthy_anisette(configured: Option<&str>) -> String {
    let mut candidates = Vec::new();
    if let Some(raw) = configured {
        if let Ok(valid) = validate_anisette_url(raw) {
            if !valid.is_empty() {
                candidates.push(valid);
            }
        }
    }
    for &node in DEFAULT_ANISETTE_NODES {
        let norm = node.trim_end_matches('/');
        if !candidates.iter().any(|c| c.eq_ignore_ascii_case(norm)) {
            candidates.push(norm.to_string());
        }
    }

    let client = match reqwest::Client::builder()
        .user_agent(concat!("MistakeBookSigner/", env!("CARGO_PKG_VERSION")))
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

    for url in &candidates {
        if let Ok(resp) = client.get(url).send().await {
            if resp.status().is_success() || resp.status().as_u16() == 405 {
                return url.clone();
            }
        }
    }

    candidates
        .into_iter()
        .next()
        .unwrap_or_else(|| DEFAULT_ANISETTE_V3_URL.to_string())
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
    let email = apple_id.trim().to_string();
    if email.is_empty() || password.is_empty() {
        return Err("请输入完整的 Apple ID 与密码。".into());
    }

    let validated_anisette = match anisette_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_anisette_url(raw)?),
        None => None,
    };

    let _guard = OpGuard::try_acquire(ActiveAuthOp::SigningIn)?;

    let active_anisette = select_healthy_anisette(validated_anisette.as_deref()).await;
    let anisette = RemoteV3AnisetteProvider::new(
        &active_anisette,
        Box::new(KeychainBridgeStorage::new()),
        "0".to_string(),
    )
    .map_err(|e| format!("初始化 Anisette v3 服务失败：{e}"))?;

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

    let login_res = AppleAccount::builder(&email)
        .anisette_provider(anisette)
        .login(password.as_str(), get_2fa)
        .await;
    // 登录请求结束后立即擦除并释放内存中的明文密码，缩短驻留窗口
    drop(password);

    let mut account =
        login_res.map_err(|e| humanize_apple_error(&format!("Apple 账户登录失败：{e}")))?;

    let mut dev_session = DeveloperSession::from_account(&mut account)
        .await
        .map_err(|e| humanize_apple_error(&format!("获取 Apple 开发者会话失败：{e}")))?;

    let (team_id, team_name, paid_team) = match dev_session.list_teams().await {
        Ok(teams) => {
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
        Err(_) => (None, None, false),
    };

    // 默认绝不静默吊销第三方（如 SideStore/AltStore）开发证书
    let sideloader = SideloaderBuilder::<MaxCertsCallbackBox, ExtensionsBehaviorCallbackBox>::new(
        dev_session,
        email.clone(),
    )
    .team_selection(TeamSelection::First)
    .max_certs_behavior(MaxCertsBehavior::Error)
    .extensions_behavior(ExtensionsBehaviorSelection::Fixed(
        ExtensionsBehavior::ReuseMain,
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
        _ => TwoFactorCallbackResponse::SubmitCode(
            code.unwrap_or_default().trim().to_string(),
        ),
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
    let _ = storage.delete(ANISETTE_STATE_KEY);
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
