use crate::release::{self, ReleaseInfo};
use crate::state::{
    AppSettings, AppState, AuthSession, BUNDLE_ID, DeviceRecord, GITHUB_REPO, KEYRING_SERVICE,
    data_dir, load_records, load_settings, now_unix, put_record, remove_record, save_settings,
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
    dev::developer_session::DeveloperSession,
    sideload::{
        SideloaderBuilder, TeamSelection,
        builder::{ExtensionsBehavior, ExtensionsBehaviorSelection, MaxCertsBehavior},
    },
    util::{
        callbacks::{ExtensionsBehaviorCallbackBox, MaxCertsCallbackBox},
        keyring_storage::KeyringStorage,
    },
};
use rootcause::prelude::report;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::oneshot;

#[derive(Serialize)]
pub struct ApiError {
    pub kind: &'static str,
    pub message: String,
}

impl ApiError {
    fn msg(message: impl Into<String>) -> Self {
        Self { kind: "message", message: message.into() }
    }
    fn usbmuxd(message: impl Into<String>) -> Self {
        Self { kind: "usbmuxd", message: message.into() }
    }
}

type CmdResult<T> = Result<T, ApiError>;

#[derive(Serialize)]
pub struct AppInfo {
    pub version: String,
    pub os: String,
    pub data_dir: String,
    pub repo: String,
    pub bundle_id: String,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        data_dir: data_dir().to_string_lossy().to_string(),
        repo: GITHUB_REPO.to_string(),
        bundle_id: BUNDLE_ID.to_string(),
    }
}

#[derive(Serialize)]
pub struct PhoneView {
    pub udid: String,
    pub name: String,
    pub ios: String,
    pub connection: String,
    pub paired: bool,
}

fn usbmuxd_missing_msg() -> String {
    if cfg!(target_os = "windows") {
        "未检测到 Apple 设备驱动服务。请从 Microsoft Store 安装「Apple 设备」(Apple Devices) 或苹果官方 iTunes，安装后重新插拔 iPhone。".into()
    } else if cfg!(target_os = "macos") {
        "无法连接 macOS 的 usbmuxd 服务。请使用支持数据传输的 USB 线连接 iPhone 并解锁屏幕。".into()
    } else {
        "无法连接 usbmuxd 服务。请先启动 usbmuxd 后重试。".into()
    }
}

#[tauri::command]
pub async fn phones() -> CmdResult<Vec<PhoneView>> {
    let mut mux = UsbmuxdConnection::default()
        .await
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?;
    let devs = mux
        .get_devices()
        .await
        .map_err(|e| ApiError::msg(format!("读取设备列表失败：{e}")))?;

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
        let provider = dev.to_provider(UsbmuxdAddr::from_env_var().unwrap_or_default(), "mistakebook-setup");
        let mut name = dev.udid.chars().take(12).collect::<String>();
        let mut ios = String::new();
        let mut paired = false;

        if let Ok(mut lockdown) = LockdownClient::connect(&provider).await {
            if let Ok(pairing) = provider.get_pairing_file().await {
                if lockdown.start_session(&pairing).await.is_ok() {
                    paired = true;
                }
            }
            if let Ok(val) = lockdown.get_value(Some("DeviceName"), None).await {
                if let Some(s) = val.as_string() {
                    name = s.to_string();
                }
            }
            if let Ok(val) = lockdown.get_value(Some("ProductVersion"), None).await {
                if let Some(s) = val.as_string() {
                    ios = s.to_string();
                }
            }
        }

        out.push(PhoneView { udid: dev.udid, name, ios, connection, paired });
    }
    Ok(out)
}

#[tauri::command]
pub async fn pair_phone(udid: String) -> CmdResult<()> {
    let mut mux = UsbmuxdConnection::default()
        .await
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?;
    let devs = mux
        .get_devices()
        .await
        .map_err(|e| ApiError::msg(format!("读取设备列表失败：{e}")))?;
    let dev = devs
        .into_iter()
        .find(|d| d.udid == udid)
        .ok_or_else(|| ApiError::msg("未找到选中的 iPhone，请检查数据线连接。"))?;
    let buid = mux
        .get_buid()
        .await
        .map_err(|e| ApiError::msg(format!("读取本机配对标识失败：{e}")))?;

    let provider =
        dev.to_provider(UsbmuxdAddr::from_env_var().unwrap_or_default(), "mistakebook-setup");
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
        IdeviceError::UserDeniedPairing => {
            ApiError::msg("你在手机上拒绝了信任请求，请重新点击「配对并信任此电脑」并在手机上选择「信任」。")
        }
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

#[derive(Serialize)]
pub struct AccountView {
    pub signed_in: bool,
    pub apple_id: Option<String>,
}

#[tauri::command]
pub async fn account(state: State<'_, Arc<AppState>>) -> CmdResult<AccountView> {
    let guard = state.auth.lock().await;
    Ok(AccountView {
        signed_in: guard.is_some(),
        apple_id: guard.as_ref().map(|a| a.apple_id.clone()),
    })
}

#[derive(Serialize, Clone)]
struct TwoFactorEvent {
    sms: bool,
    unknown: bool,
    hint: String,
    last_error: Option<String>,
    numbers: Vec<TrustedNumber>,
}

#[tauri::command]
pub async fn sign_in(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    apple_id: String,
    password: String,
) -> CmdResult<AccountView> {
    let email = apple_id.trim().to_string();
    let settings = load_settings();
    let storage = KeyringStorage::new(KEYRING_SERVICE.to_string());
    let anisette = RemoteV3AnisetteProvider::new(
        &settings.anisette_url,
        Box::new(storage),
        "0".to_string(),
    )
    .map_err(|e| ApiError::msg(format!("初始化 Anisette 认证服务失败：{e}")))?;

    let state_arc = state.inner().clone();
    let app_clone = app.clone();

    let get_2fa = move |params: TwoFactorCallbackParams| {
        let state_inner = state_arc.clone();
        let app_inner = app_clone.clone();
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

            let (tx, rx) = oneshot::channel::<TwoFactorCallbackResponse>();
            *state_inner.twofa_tx.lock().await = Some(tx);
            let _ = app_inner.emit(
                "twofa-required",
                TwoFactorEvent {
                    sms: params.sms,
                    unknown: params.unknown,
                    hint,
                    last_error: params.last_error,
                    numbers: params.numbers,
                },
            );

            rx.await.map_err(|_| report!("已取消双重认证"))
        }
    };

    let mut account = AppleAccount::builder(&email)
        .anisette_provider(anisette)
        .login(&password, get_2fa)
        .await
        .map_err(|e| ApiError::msg(format!("Apple 账户登录失败：{e}")))?;

    let dev_session = DeveloperSession::from_account(&mut account)
        .await
        .map_err(|e| ApiError::msg(format!("获取 Apple 开发者会话失败：{e}")))?;

    let sideloader = SideloaderBuilder::<MaxCertsCallbackBox, ExtensionsBehaviorCallbackBox>::new(
        dev_session,
        email.clone(),
    )
    .team_selection(TeamSelection::First)
    .max_certs_behavior(MaxCertsBehavior::Revoke)
    .extensions_behavior(ExtensionsBehaviorSelection::Fixed(ExtensionsBehavior::ReuseMain))
    .storage(Box::new(KeyringStorage::new(KEYRING_SERVICE.to_string())))
    .machine_name("MistakeBook Setup".to_string())
    .build();

    *state.auth.lock().await = Some(AuthSession { apple_id: email.clone(), sideloader });
    Ok(AccountView { signed_in: true, apple_id: Some(email) })
}

#[tauri::command]
pub async fn submit_2fa(
    state: State<'_, Arc<AppState>>,
    action: String,
    code: Option<String>,
    number_id: Option<u32>,
) -> CmdResult<()> {
    let tx = state
        .twofa_tx
        .lock()
        .await
        .take()
        .ok_or_else(|| ApiError::msg("当前没有等待中的双重认证请求。"))?;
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
pub async fn sign_out(state: State<'_, Arc<AppState>>) -> CmdResult<()> {
    *state.auth.lock().await = None;
    *state.twofa_tx.lock().await = None;
    Ok(())
}

#[tauri::command]
pub async fn latest_release() -> CmdResult<ReleaseInfo> {
    release::latest().await.map_err(ApiError::msg)
}

#[tauri::command]
pub fn get_settings() -> AppSettings {
    load_settings()
}

#[tauri::command]
pub fn update_settings(settings: AppSettings) -> CmdResult<()> {
    save_settings(&settings).map_err(ApiError::msg)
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
) -> CmdResult<DeviceRecord> {
    let mut mux = UsbmuxdConnection::default()
        .await
        .map_err(|_| ApiError::usbmuxd(usbmuxd_missing_msg()))?;
    let devs = mux
        .get_devices()
        .await
        .map_err(|e| ApiError::msg(format!("读取设备失败：{e}")))?;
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
    let provider = dev.to_provider(UsbmuxdAddr::from_env_var().unwrap_or_default(), "mistakebook-setup");

    if state.auth.lock().await.is_none() {
        return Err(ApiError::msg("请先在第 2 步登录你的 Apple 账户。"));
    }

    let mut phone_name = target_udid.chars().take(12).collect::<String>();
    let mut ios = String::new();
    let mut paired = false;
    if let Ok(mut lockdown) = LockdownClient::connect(&provider).await {
        if let Ok(pairing) = provider.get_pairing_file().await {
            if lockdown.start_session(&pairing).await.is_ok() {
                paired = true;
            }
        }
        if let Ok(v) = lockdown.get_value(Some("DeviceName"), None).await {
            if let Some(s) = v.as_string() {
                phone_name = s.to_string();
            }
        }
        if let Ok(v) = lockdown.get_value(Some("ProductVersion"), None).await {
            if let Some(s) = v.as_string() {
                ios = s.to_string();
            }
        }
    }

    if !paired {
        return Err(ApiError::msg(
            "这台 iPhone 尚未信任此电脑。请先在第 1 步点击「配对并信任此电脑」，并在手机上点「信任」+ 输入锁屏密码。",
        ));
    }

    if let Ok(mut amfi) = AmfiClient::connect(&provider).await {
        if let Ok(false) = amfi.get_developer_mode_status().await {
            let _ = amfi.reveal_developer_mode_option_in_ui().await;
            return Err(ApiError::msg(
                "iPhone 尚未开启「开发者模式」。已自动在手机上显示开关：请前往「设置 → 隐私与安全性 → 开发者模式」开启并重启手机，重启后点「打开」再回到此处点击安装。",
            ));
        }
    }

    let (ipa_path, release_tag) = match local_ipa.filter(|s| !s.trim().is_empty()) {
        Some(p) => {
            let pb = PathBuf::from(&p);
            if !pb.is_file() {
                return Err(ApiError::msg(format!("找不到本地 IPA 文件：{p}")));
            }
            (pb, "local".to_string())
        }
        None => {
            let rel = release::latest().await.map_err(ApiError::msg)?;
            let pb = release::download(&app, &rel).await.map_err(ApiError::msg)?;
            (pb, rel.tag)
        }
    };

    let _ = app.emit("progress", serde_json::json!({ "text": "正在使用个人证书签名并安装「错题本」…", "pct": 45 }));

    let app_for_cb = app.clone();
    let progress_cb = move |p: f32| {
        let pct = 45 + (p.clamp(0.0, 1.0) * 53.0) as u32;
        let _ = app_for_cb.emit(
            "progress",
            serde_json::json!({ "text": format!("正在写入并安装到 iPhone… ({pct}%)"), "pct": pct }),
        );
        std::future::ready(())
    };

    let apple_id = {
        let mut guard = state.auth.lock().await;
        let auth = guard
            .as_mut()
            .ok_or_else(|| ApiError::msg("请先在第 2 步登录你的 Apple 账户。"))?;
        auth.sideloader
            .install_app(&provider, ipa_path, false, Some(progress_cb), None)
            .await
            .map_err(|e| ApiError::msg(format!("签名或安装失败：{e}")))?;
        auth.apple_id.clone()
    };

    let now = now_unix();
    let record = DeviceRecord {
        udid: target_udid,
        phone_name,
        ios,
        apple_id,
        release_tag,
        signed_at: now,
        expires_at: now + 7 * 86_400,
    };
    put_record(record.clone()).map_err(ApiError::msg)?;
    let _ = app.emit("progress", serde_json::json!({ "text": "「错题本」已安装到你的 iPhone！", "pct": 100 }));
    Ok(record)
}
