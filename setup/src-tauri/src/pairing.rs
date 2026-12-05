use crate::state::BUNDLE_ID;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use idevice::IdeviceService;
use idevice::afc::opcode::AfcFopenMode;
use idevice::house_arrest::HouseArrestClient;
use idevice::installation_proxy::InstallationProxyClient;
use idevice::lockdown::LockdownClient;
use idevice::provider::IdeviceProvider;
use idevice::usbmuxd::UsbmuxdConnection;
use std::time::Duration;

pub const SANDBOX_PAIRING_DIR: &str = "/Documents/Pairing";
pub const SANDBOX_PAIRING_PATH: &str = "/Documents/Pairing/pairingFile.plist";
const SANDBOX_PAIRING_TMP_PATH: &str = "/Documents/Pairing/pairingFile.plist.tmp";
pub const PAIRING_SCHEME_PREFIX: &str = "mistakebook://pairing?data=";

const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const AFC_IO_TIMEOUT: Duration = Duration::from_secs(20);

/// 读取设备配对记录，补充 UDID 字段并尽可能开启 Wi-Fi 无线调试开关，随后序列化为标准 XML plist 字节流。
pub async fn build_device_pairing_bytes(
    mux: &mut UsbmuxdConnection,
    provider: &dyn IdeviceProvider,
    udid: &str,
) -> Result<Vec<u8>, String> {
    let mut pairing = tokio::time::timeout(RPC_TIMEOUT, mux.get_pair_record(udid))
        .await
        .map_err(|_| "读取设备配对记录超时，请确认 USB 数据线稳定并重试。".to_string())?
        .map_err(|e| format!("读取设备配对记录失败（请先信任此电脑）：{e}"))?;
    pairing.udid = Some(udid.to_string());

    // 尽量开启 iPhone 无线调试标记，便于后续端内通过 10.7.0.1（LocalDevVPN / Karing）建立本机回环会话
    if let Ok(Ok(mut lc)) =
        tokio::time::timeout(RPC_TIMEOUT, LockdownClient::connect(provider)).await
    {
        if tokio::time::timeout(RPC_TIMEOUT, lc.start_session(&pairing))
            .await
            .is_ok_and(|r| r.is_ok())
        {
            match tokio::time::timeout(
                RPC_TIMEOUT,
                lc.set_value(
                    "EnableWifiDebugging",
                    true.into(),
                    Some("com.apple.mobile.wireless_lockdown"),
                ),
            )
            .await
            {
                Ok(Ok(_)) => {}
                Ok(Err(e)) => {
                    log::warn!("Failed to set EnableWifiDebugging on {udid} (non-fatal): {e}");
                }
                Err(_) => {
                    log::warn!("Timed out setting EnableWifiDebugging on {udid} (non-fatal)");
                }
            }
        }
    }

    pairing
        .serialize()
        .map_err(|e| format!("序列化设备配对文件失败：{e}"))
}

/// 在已安装的用户应用中定位当前设备上的 MistakeBook 实际 Bundle ID（形如 com.local.mistakebook.<TEAM_ID>）。
pub async fn resolve_installed_mistakebook_bundle_id(
    provider: &dyn IdeviceProvider,
    preferred_team_id: Option<&str>,
) -> Result<String, String> {
    let preferred = preferred_team_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|tid| format!("{BUNDLE_ID}.{tid}"));

    let mut instproxy =
        tokio::time::timeout(RPC_TIMEOUT, InstallationProxyClient::connect(provider))
            .await
            .map_err(|_| "连接 iPhone 应用列表服务超时，请解锁屏幕后重试。".to_string())?
            .map_err(|e| format!("连接 iPhone 应用列表服务失败：{e}"))?;

    let apps = tokio::time::timeout(AFC_IO_TIMEOUT, instproxy.get_apps(Some("User"), None))
        .await
        .map_err(|_| "查询 iPhone 已安装应用超时，请稍后重试。".to_string())?
        .map_err(|e| format!("查询 iPhone 已安装应用失败：{e}"))?;

    if let Some(ref target) = preferred {
        if apps.contains_key(target) {
            return Ok(target.clone());
        }
    }

    let prefix_with_dot = format!("{BUNDLE_ID}.");
    if let Some((bundle_id, _)) = apps
        .iter()
        .find(|(bid, _)| bid.as_str() == BUNDLE_ID || bid.starts_with(&prefix_with_dot))
    {
        return Ok(bundle_id.clone());
    }

    if let Some(target) = preferred {
        return Ok(target);
    }

    Err("未在 iPhone 上找到已安装的「错题本」应用，请先完成安装后再写入续签凭证。".into())
}

/// 通过 House Arrest + AFC 将设备配对文件原子写入 MistakeBook App 沙盒容器的 `Documents/Pairing/pairingFile.plist`。
pub async fn inject_pairing_into_sandbox(
    provider: &dyn IdeviceProvider,
    bundle_id: &str,
    pairing_bytes: &[u8],
) -> Result<(), String> {
    let mut last_err = String::new();
    for attempt in 0..3 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(800)).await;
        }
        match try_inject_once(provider, bundle_id, pairing_bytes).await {
            Ok(()) => return Ok(()),
            Err(e) => {
                log::warn!(
                    "House Arrest pairing injection attempt {} for {} failed: {}",
                    attempt + 1,
                    bundle_id,
                    e
                );
                last_err = e;
            }
        }
    }
    Err(last_err)
}

async fn try_inject_once(
    provider: &dyn IdeviceProvider,
    bundle_id: &str,
    pairing_bytes: &[u8],
) -> Result<(), String> {
    let house_arrest = tokio::time::timeout(RPC_TIMEOUT, HouseArrestClient::connect(provider))
        .await
        .map_err(|_| "连接 House Arrest 沙盒服务超时，请解锁 iPhone 后重试。".to_string())?
        .map_err(|e| format!("连接 House Arrest 沙盒服务失败：{e}"))?;
    let mut afc =
        tokio::time::timeout(RPC_TIMEOUT, house_arrest.vend_documents(bundle_id.to_string()))
            .await
            .map_err(|_| format!("打开应用沙盒 Documents 容器超时（{bundle_id}）。"))?
            .map_err(|e| format!("打开应用沙盒 Documents 容器失败（{bundle_id}）：{e}"))?;

    // 确保 /Documents/Pairing 目录存在
    let _ = tokio::time::timeout(RPC_TIMEOUT, afc.mk_dir(SANDBOX_PAIRING_DIR)).await;

    // 先写入临时文件，再通过 AFC rename_path 原子替换目标 pairingFile.plist，避免半写损坏
    let mut remote_file =
        tokio::time::timeout(RPC_TIMEOUT, afc.open(SANDBOX_PAIRING_TMP_PATH, AfcFopenMode::Wr))
            .await
            .map_err(|_| "在沙盒内创建临时配对文件超时。".to_string())?
            .map_err(|e| format!("在沙盒内创建临时配对文件失败：{e}"))?;

    if let Err(e) = tokio::time::timeout(AFC_IO_TIMEOUT, remote_file.write_entire(pairing_bytes))
        .await
        .map_err(|_| "写入临时配对文件到 iPhone 沙盒超时。".to_string())
        .and_then(|r| r.map_err(|e| format!("写入配对文件到 iPhone 沙盒失败：{e}")))
    {
        let _ = tokio::time::timeout(RPC_TIMEOUT, remote_file.close()).await;
        let _ = tokio::time::timeout(RPC_TIMEOUT, afc.remove(SANDBOX_PAIRING_TMP_PATH)).await;
        return Err(e);
    }

    tokio::time::timeout(RPC_TIMEOUT, remote_file.close())
        .await
        .map_err(|_| "关闭沙盒配对文件句柄超时。".to_string())?
        .map_err(|e| format!("关闭沙盒配对文件句柄失败：{e}"))?;

    if let Err(e) = tokio::time::timeout(
        RPC_TIMEOUT,
        afc.rename(SANDBOX_PAIRING_TMP_PATH, SANDBOX_PAIRING_PATH),
    )
    .await
    .map_err(|_| "原子替换沙盒配对文件超时。".to_string())
    .and_then(|r| r.map_err(|e| format!("原子替换沙盒配对文件失败：{e}")))
    {
        let _ = tokio::time::timeout(RPC_TIMEOUT, afc.remove(SANDBOX_PAIRING_TMP_PATH)).await;
        return Err(e);
    }

    Ok(())
}

/// 生成 `mistakebook://pairing?data=<base64url>` 自定义 URL Scheme 导入链接，作为手动兜底方式。
pub fn build_pairing_scheme_url(pairing_bytes: &[u8]) -> String {
    let encoded = URL_SAFE_NO_PAD.encode(pairing_bytes);
    format!("{PAIRING_SCHEME_PREFIX}{encoded}")
}
