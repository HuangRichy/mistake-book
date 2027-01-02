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
        && tokio::time::timeout(RPC_TIMEOUT, lc.start_session(&pairing))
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

    pairing
        .serialize()
        .map_err(|e| format!("序列化设备配对文件失败：{e}"))
}

const LOOKUP_RETRY_DELAY: Duration = Duration::from_secs(1);
const MAX_LOOKUP_RETRIES: usize = 2;

fn is_lookup_failed(err: &str) -> bool {
    err.contains("InstallationLookupFailed") || err.contains("ApplicationLookupFailed")
}

fn is_matching_mistakebook_bundle_id(bundle_id: &str) -> bool {
    if bundle_id == BUNDLE_ID {
        return true;
    }
    let Some(suffix) = bundle_id
        .strip_prefix(BUNDLE_ID)
        .and_then(|rest| rest.strip_prefix('.'))
    else {
        return false;
    };
    suffix.len() == 10
        && suffix
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

fn select_mistakebook_bundle_id(
    bundle_ids: impl IntoIterator<Item = String>,
    preferred_team_id: Option<&str>,
) -> Result<String, String> {
    let preferred = preferred_team_id
        .map(str::trim)
        .filter(|s| {
            s.len() == 10
                && s.bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        })
        .map(|tid| format!("{BUNDLE_ID}.{tid}"));

    let mut matches: Vec<String> = bundle_ids
        .into_iter()
        .filter(|bid| is_matching_mistakebook_bundle_id(bid))
        .collect();
    matches.sort();
    matches.dedup();

    if let Some(ref target) = preferred
        && matches.iter().any(|bid| bid == target)
    {
        return Ok(target.clone());
    }
    if matches.len() == 1 {
        return Ok(matches.remove(0));
    }
    if matches.len() > 1 {
        return Err(
            "检测到多个「错题本」签名包名，无法唯一确定目标应用，请先指定开发者团队或保留单一版本后重试。"
                .into(),
        );
    }

    Err("未在 iPhone 已安装的用户应用中找到「错题本」（InstallationLookupFailed），请确认应用已安装完成并解锁屏幕后重试。".into())
}

/// 在已安装的用户应用中定位当前设备上的 MistakeBook 真实 `CFBundleIdentifier`（绝不猜测拼接未验证包名）。
pub async fn resolve_installed_mistakebook_bundle_id(
    provider: &dyn IdeviceProvider,
    preferred_team_id: Option<&str>,
) -> Result<String, String> {
    let mut instproxy =
        tokio::time::timeout(RPC_TIMEOUT, InstallationProxyClient::connect(provider))
            .await
            .map_err(|_| "连接 iPhone 应用列表服务超时，请解锁屏幕后重试。".to_string())?
            .map_err(|e| format!("连接 iPhone 应用列表服务失败：{e}"))?;

    let apps = tokio::time::timeout(AFC_IO_TIMEOUT, instproxy.get_apps(Some("User"), None))
        .await
        .map_err(|_| "查询 iPhone 已安装应用超时，请稍后重试。".to_string())?
        .map_err(|e| format!("查询 iPhone 已安装应用失败：{e}"))?;

    select_mistakebook_bundle_id(apps.into_keys(), preferred_team_id)
}

async fn resolve_with_retries(
    provider: &dyn IdeviceProvider,
    preferred_team_id: Option<&str>,
) -> Result<String, String> {
    let mut last_err = String::new();
    for attempt in 0..=MAX_LOOKUP_RETRIES {
        if attempt > 0 {
            tokio::time::sleep(LOOKUP_RETRY_DELAY).await;
        }
        match resolve_installed_mistakebook_bundle_id(provider, preferred_team_id).await {
            Ok(bid) => return Ok(bid),
            Err(e) => {
                log::warn!(
                    "Resolve installed MistakeBook bundle ID attempt {} failed: {}",
                    attempt + 1,
                    e
                );
                // 仅对查找失败（刚装完尚未刷新索引）重试；遇到锁屏、断连、超时立即快速失败
                if !is_lookup_failed(&e) {
                    return Err(e);
                }
                last_err = e;
            }
        }
    }
    Err(last_err)
}

/// 通过 House Arrest（优先 `vend_container`，失败回退 `vend_documents`）+ AFC 将设备配对文件原子写入
/// MistakeBook App 沙盒容器的 `/Documents/Pairing/pairingFile.plist`。
///
/// 返回实际写入成功的真实 `CFBundleIdentifier` 以便调用方持久化到 `devices.json`。
pub async fn inject_pairing_into_sandbox(
    provider: &dyn IdeviceProvider,
    initial_bundle_id: Option<&str>,
    preferred_team_id: Option<&str>,
    pairing_bytes: &[u8],
) -> Result<String, String> {
    let mut current_bundle_id = match initial_bundle_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(bid) => bid.to_string(),
        None => resolve_with_retries(provider, preferred_team_id).await?,
    };

    let mut last_err = String::new();
    for attempt in 0..=MAX_LOOKUP_RETRIES {
        if attempt > 0 {
            tokio::time::sleep(LOOKUP_RETRY_DELAY).await;
        }
        match try_inject_once(provider, &current_bundle_id, pairing_bytes).await {
            Ok(()) => return Ok(current_bundle_id),
            Err(e) => {
                log::warn!(
                    "House Arrest pairing injection attempt {} for {} failed: {}",
                    attempt + 1,
                    current_bundle_id,
                    e
                );
                // 遇到锁屏、USB 断连或超时等非查找错误立即快速失败，避免无谓阻塞重试
                if !is_lookup_failed(&e) {
                    return Err(e);
                }
                last_err = e;

                // 仅当遇到 InstallationLookupFailed / ApplicationLookupFailed 时，重新通过 installation_proxy 查询真实包名再重试
                if attempt < MAX_LOOKUP_RETRIES {
                    match resolve_installed_mistakebook_bundle_id(provider, preferred_team_id).await
                    {
                        Ok(resolved) => {
                            if resolved != current_bundle_id {
                                log::info!(
                                    "Resolved actual installed Bundle ID via installation_proxy: {} -> {}",
                                    current_bundle_id,
                                    resolved
                                );
                                current_bundle_id = resolved;
                            }
                        }
                        Err(resolve_err) => {
                            log::warn!(
                                "installation_proxy re-lookup after lookup failure failed: {}",
                                resolve_err
                            );
                            if !is_lookup_failed(&resolve_err) {
                                return Err(resolve_err);
                            }
                        }
                    }
                }
            }
        }
    }
    Err(last_err)
}

async fn open_sandbox_afc(
    provider: &dyn IdeviceProvider,
    bundle_id: &str,
) -> Result<idevice::afc::AfcClient, String> {
    let house_arrest = tokio::time::timeout(RPC_TIMEOUT, HouseArrestClient::connect(provider))
        .await
        .map_err(|_| "连接 House Arrest 沙盒服务超时，请解锁 iPhone 后重试。".to_string())?
        .map_err(|e| format!("连接 House Arrest 沙盒服务失败：{e}"))?;

    // 自签应用带有 get-task-allow，优先使用 vend_container 访问完整沙盒容器（无需开启 UIFileSharingEnabled）
    match tokio::time::timeout(
        RPC_TIMEOUT,
        house_arrest.vend_container(bundle_id.to_string()),
    )
    .await
    {
        Ok(Ok(afc)) => Ok(afc),
        Ok(Err(container_err)) => {
            log::warn!(
                "House Arrest vend_container failed for {} ({}), falling back to vend_documents",
                bundle_id,
                container_err
            );
            let house_arrest_fallback =
                tokio::time::timeout(RPC_TIMEOUT, HouseArrestClient::connect(provider))
                    .await
                    .map_err(|_| {
                        format!(
                            "打开应用沙盒容器失败（{bundle_id}）：{container_err}；回退连接 House Arrest 超时"
                        )
                    })?
                    .map_err(|e| {
                        format!(
                            "打开应用沙盒容器失败（{bundle_id}）：{container_err}；回退连接失败：{e}"
                        )
                    })?;

            tokio::time::timeout(
                RPC_TIMEOUT,
                house_arrest_fallback.vend_documents(bundle_id.to_string()),
            )
            .await
            .map_err(|_| {
                format!(
                    "打开应用沙盒容器失败（{bundle_id}）：{container_err}；回退 Documents 容器超时"
                )
            })?
            .map_err(|doc_err| {
                format!(
                    "打开应用沙盒容器失败（{bundle_id}）：vend_container={container_err}；vend_documents={doc_err}"
                )
            })
        }
        Err(_) => Err(format!("打开应用沙盒容器超时（{bundle_id}）。")),
    }
}

async fn try_inject_once(
    provider: &dyn IdeviceProvider,
    bundle_id: &str,
    pairing_bytes: &[u8],
) -> Result<(), String> {
    let mut afc = open_sandbox_afc(provider, bundle_id).await?;

    // 确保 /Documents/Pairing 目录存在
    let _ = tokio::time::timeout(RPC_TIMEOUT, afc.mk_dir(SANDBOX_PAIRING_DIR)).await;

    // 先写入临时文件，再通过 AFC rename 原子替换目标 pairingFile.plist，避免半写损坏
    let mut remote_file = tokio::time::timeout(
        RPC_TIMEOUT,
        afc.open(SANDBOX_PAIRING_TMP_PATH, AfcFopenMode::Wr),
    )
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

/// 生成 `mistakebook://pairing?enc=deflate&data=<base64url>` 自定义 URL Scheme 导入链接，
/// 使用 raw deflate（RFC 1951，与 iOS `NSData.CompressionAlgorithm.zlib` / `COMPRESSION_ZLIB` 兼容）压缩载荷以避免超长 URL 截断。
pub fn build_pairing_scheme_url(pairing_bytes: &[u8]) -> String {
    use flate2::{Compression, write::DeflateEncoder};
    use std::io::Write;

    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::best());
    if encoder.write_all(pairing_bytes).is_ok()
        && let Ok(compressed) = encoder.finish()
        && !compressed.is_empty()
        && compressed.len() < pairing_bytes.len()
    {
        let encoded = URL_SAFE_NO_PAD.encode(&compressed);
        return format!("mistakebook://pairing?enc=deflate&data={encoded}");
    }
    let encoded = URL_SAFE_NO_PAD.encode(pairing_bytes);
    format!("{PAIRING_SCHEME_PREFIX}{encoded}")
}

#[cfg(test)]
mod tests {
    use super::select_mistakebook_bundle_id;
    use crate::state::BUNDLE_ID;

    #[test]
    fn selects_exact_or_strict_team_id_suffix_and_fails_closed_when_ambiguous() {
        assert_eq!(
            select_mistakebook_bundle_id(vec![BUNDLE_ID.to_string()], None).unwrap(),
            BUNDLE_ID
        );
        let team_a = format!("{BUNDLE_ID}.AB12CD34EF");
        let team_b = format!("{BUNDLE_ID}.ZX98YW76VU");
        assert_eq!(
            select_mistakebook_bundle_id(
                vec![
                    format!("{BUNDLE_ID}.evilapp"),
                    format!("{BUNDLE_ID}.lower12345"),
                    team_a.clone(),
                ],
                None
            )
            .unwrap(),
            team_a
        );
        assert_eq!(
            select_mistakebook_bundle_id(vec![team_b.clone(), team_a.clone()], Some("AB12CD34EF"))
                .unwrap(),
            team_a
        );
        assert!(
            select_mistakebook_bundle_id(vec![team_b, team_a], None).is_err(),
            "multiple valid bundle IDs without preferred_team_id must fail closed"
        );
        assert!(
            select_mistakebook_bundle_id(vec![format!("{BUNDLE_ID}.evilapp")], None).is_err(),
            "non-TeamID suffixes must be ignored"
        );
    }
}
