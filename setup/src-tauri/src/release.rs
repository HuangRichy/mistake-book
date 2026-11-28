use crate::state::{GITHUB_REPO, ensure_dir, load_settings};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseInfo {
    pub tag: String,
    pub name: String,
    pub asset_name: String,
    pub download_url: String,
    pub size: u64,
    pub published_at: String,
}

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    name: Option<String>,
    published_at: Option<String>,
    draft: Option<bool>,
    assets: Vec<GhAsset>,
}

#[derive(Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("MistakeBookSetup/", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|e| e.to_string())
}

fn apply_mirror(url: &str, mirror: &str) -> String {
    let m = mirror.trim();
    if m.is_empty() {
        return url.to_string();
    }
    if m.ends_with('/') {
        format!("{m}{url}")
    } else {
        format!("{m}/{url}")
    }
}

pub async fn latest() -> Result<ReleaseInfo, String> {
    let client = http_client()?;
    let url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=30");
    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("无法连接 GitHub 获取最新版本（国内网络可在「设置」配置镜像，或直接选择本地 IPA）：{e}"))?;

    if resp.status().as_u16() == 403 || resp.status().as_u16() == 429 {
        return Err("GitHub 匿名请求暂时达到上限，请稍后再试或直接选择本地 .ipa 文件。".into());
    }
    if !resp.status().is_success() {
        return Err(format!("获取 GitHub Releases 失败（HTTP {}）。", resp.status()));
    }

    let releases: Vec<GhRelease> = resp.json().await.map_err(|e| e.to_string())?;
    for rel in releases {
        if rel.draft.unwrap_or(false) {
            continue;
        }
        if let Some(asset) = rel.assets.into_iter().find(|a| a.name.to_lowercase().ends_with(".ipa")) {
            return Ok(ReleaseInfo {
                tag: rel.tag_name.clone(),
                name: rel.name.unwrap_or(rel.tag_name),
                asset_name: asset.name,
                download_url: asset.browser_download_url,
                size: asset.size,
                published_at: rel.published_at.unwrap_or_default(),
            });
        }
    }
    Err("仓库 Releases 中暂未找到 .ipa 文件，请点击「选择本地 .ipa 文件」。".into())
}

pub async fn download(app: &AppHandle, info: &ReleaseInfo) -> Result<PathBuf, String> {
    let cache = ensure_dir("cache");
    let safe_name = format!("{}-{}", info.tag.replace(['/', '\\', ':'], "_"), info.asset_name);
    let dest = cache.join(&safe_name);
    if let Ok(meta) = std::fs::metadata(&dest) {
        if info.size > 0 && meta.len() == info.size {
            let _ = app.emit("progress", serde_json::json!({ "text": format!("已复用本地缓存 {}", info.asset_name), "pct": 35 }));
            return Ok(dest);
        }
    }

    let settings = load_settings();
    let url = apply_mirror(&info.download_url, &settings.github_mirror);
    let _ = app.emit("progress", serde_json::json!({ "text": format!("正在下载 {}…", info.asset_name), "pct": 10 }));

    let client = http_client()?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("下载 IPA 失败（建议在「设置」填写 GitHub 镜像加速地址，或选择本地 IPA）：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载 IPA 失败（HTTP {}）。", resp.status()));
    }

    let total = resp.content_length().unwrap_or(info.size);
    let tmp = cache.join(format!("{safe_name}.part"));
    let mut file = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
    let mut stream = resp.bytes_stream();
    let mut written: u64 = 0;

    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| e.to_string())?;
        tokio::io::AsyncWriteExt::write_all(&mut file, &bytes).await.map_err(|e| e.to_string())?;
        written += bytes.len() as u64;
        if total > 0 {
            let pct = 10 + ((written as f64 / total as f64) * 30.0).min(30.0) as u32;
            let _ = app.emit("progress", serde_json::json!({ "text": format!("正在下载 {}…", info.asset_name), "pct": pct }));
        }
    }
    tokio::io::AsyncWriteExt::flush(&mut file).await.map_err(|e| e.to_string())?;
    drop(file);
    std::fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
    Ok(dest)
}
