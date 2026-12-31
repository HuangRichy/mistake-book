use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use reqwest::Client;
use reqwest::header::RETRY_AFTER;
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;

use crate::sync::is_allowed_sync_url_str;
use crate::types::{CoreError, now_epoch_ms};

pub const DEFAULT_GEMINI_MODEL: &str = "gemini-helium";
pub const DEFAULT_GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com";
pub const DEFAULT_OPENAI_BASE_URL: &str = "https://api.openai.com/v1";
pub const DEFAULT_MAX_RETRY_WAIT_MS: u64 = 30_000;
pub const MAX_VLM_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum VlmProtocol {
    Gemini,
    OpenAi,
}

/// Optional page-range slice descriptor for multi-page PDF/document VLM requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct FileSliceSpec {
    pub start_page: u32,
    pub end_page: u32,
    pub chunk_index: Option<u32>,
}

#[derive(Clone, uniffi::Record)]
pub struct VlmRequestConfig {
    pub protocol: VlmProtocol,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub max_concurrency: u32,
    pub timeout_secs: u32,
    pub max_retries: u32,
}

impl std::fmt::Debug for VlmRequestConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VlmRequestConfig")
            .field("protocol", &self.protocol)
            .field("base_url", &self.base_url)
            .field(
                "api_key",
                &if self.api_key.trim().is_empty() {
                    "<empty>"
                } else {
                    "<redacted>"
                },
            )
            .field("model", &self.model)
            .field("max_concurrency", &self.max_concurrency)
            .field("timeout_secs", &self.timeout_secs)
            .field("max_retries", &self.max_retries)
            .finish()
    }
}

/// Validates a VLM model identifier against path traversal, query/fragment injection, and control chars.
pub fn validate_vlm_model_name(model: &str) -> Result<(), CoreError> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    if trimmed.contains("..")
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.contains('\\')
        || trimmed.contains("//")
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(CoreError::Validation {
            message: "Invalid VLM model name (must not contain '..', '?', '#', '\\\\', whitespace, or leading/trailing '/')".to_string(),
        });
    }
    Ok(())
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct VlmBatchImageRequest {
    pub request_id: String,
    pub prompt: String,
    pub image_bytes: Vec<u8>,
    pub mime_type: String,
    pub file_slice: Option<FileSliceSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct VlmBatchItemResult {
    pub request_id: String,
    pub ok: bool,
    pub text: Option<String>,
    pub error_message: Option<String>,
    pub status_code: Option<u16>,
    pub duration_ms: u64,
}

/// Gemma 4 on-device model family catalog.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
pub enum Gemma4Model {
    E2b,
    E4b,
    Size12b,
    Size26bMoe,
    Size31b,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct Gemma4ModelSpec {
    pub model: Gemma4Model,
    pub model_id: String,
    pub display_name: String,
    pub total_params: String,
    pub active_params: String,
    pub context_window_tokens: u32,
    pub recommended_ram_gb: u32,
    pub architecture: String,
    pub supports_vision: bool,
    pub guidance: String,
}

pub fn gemma4_model_spec(model: Gemma4Model) -> Gemma4ModelSpec {
    match model {
        Gemma4Model::E2b => Gemma4ModelSpec {
            model,
            model_id: "gemma-4-e2b".to_string(),
            display_name: "Gemma 4 E2B".to_string(),
            total_params: "2B effective (compact)".to_string(),
            active_params: "2B".to_string(),
            context_window_tokens: 131_072,
            recommended_ram_gb: 4,
            architecture: "Dense Effective".to_string(),
            supports_vision: true,
            guidance: "Best for mainstream phones (4-6 GB free RAM) and fast offline OCR checks."
                .to_string(),
        },
        Gemma4Model::E4b => Gemma4ModelSpec {
            model,
            model_id: "gemma-4-e4b".to_string(),
            display_name: "Gemma 4 E4B".to_string(),
            total_params: "4B effective".to_string(),
            active_params: "4B".to_string(),
            context_window_tokens: 131_072,
            recommended_ram_gb: 6,
            architecture: "Dense Effective".to_string(),
            supports_vision: true,
            guidance: "Balanced mobile choice (6-8 GB free RAM) for tutoring hints and clean Markdown."
                .to_string(),
        },
        Gemma4Model::Size12b => Gemma4ModelSpec {
            model,
            model_id: "gemma-4-12b".to_string(),
            display_name: "Gemma 4 12B".to_string(),
            total_params: "12B".to_string(),
            active_params: "12B".to_string(),
            context_window_tokens: 262_144,
            recommended_ram_gb: 12,
            architecture: "Dense".to_string(),
            supports_vision: true,
            guidance: "Recommended for flagship tablets / 12-16 GB RAM devices with long-context reasoning."
                .to_string(),
        },
        Gemma4Model::Size26bMoe => Gemma4ModelSpec {
            model,
            model_id: "gemma-4-26b-a4b".to_string(),
            display_name: "Gemma 4 26B MoE".to_string(),
            total_params: "26B".to_string(),
            active_params: "4B active".to_string(),
            context_window_tokens: 262_144,
            recommended_ram_gb: 20,
            architecture: "MoE (A4B)".to_string(),
            supports_vision: true,
            guidance: "High quality with 4B active-parameter latency; needs ~20 GB VRAM/unified RAM."
                .to_string(),
        },
        Gemma4Model::Size31b => Gemma4ModelSpec {
            model,
            model_id: "gemma-4-31b".to_string(),
            display_name: "Gemma 4 31B Dense".to_string(),
            total_params: "31B".to_string(),
            active_params: "31B".to_string(),
            context_window_tokens: 262_144,
            recommended_ram_gb: 24,
            architecture: "Dense".to_string(),
            supports_vision: true,
            guidance: "Maximum local quality for workstations/LAN servers with >=24 GB VRAM/unified RAM."
                .to_string(),
        },
    }
}

pub fn list_gemma4_model_specs() -> Vec<Gemma4ModelSpec> {
    vec![
        gemma4_model_spec(Gemma4Model::E2b),
        gemma4_model_spec(Gemma4Model::E4b),
        gemma4_model_spec(Gemma4Model::Size12b),
        gemma4_model_spec(Gemma4Model::Size26bMoe),
        gemma4_model_spec(Gemma4Model::Size31b),
    ]
}

/// Parses an HTTP `Retry-After` header value supporting both numeric seconds and HTTP-date formats.
/// Clamped to `[0, 30_000]` ms so servers cannot stall mobile workers indefinitely.
pub fn parse_retry_after_header_ms(header_value: &str, now_epoch_ms_val: i64) -> Option<u64> {
    let trimmed = header_value.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Ok(seconds) = trimmed.parse::<f64>()
        && seconds.is_finite()
        && seconds >= 0.0
    {
        let ms = (seconds * 1000.0).round() as u64;
        return Some(ms.min(DEFAULT_MAX_RETRY_WAIT_MS));
    }

    if let Ok(parsed_time) = httpdate::parse_http_date(trimmed) {
        let now_time = if now_epoch_ms_val >= 0 {
            UNIX_EPOCH + Duration::from_millis(now_epoch_ms_val as u64)
        } else {
            SystemTime::now()
        };
        let delta_ms = parsed_time
            .duration_since(now_time)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        return Some(delta_ms.min(DEFAULT_MAX_RETRY_WAIT_MS));
    }

    None
}

/// Redacts all API keys/tokens (`x-goog-api-key`, `apikey`, `key=`, `Bearer`, `Basic`, `sk-`, `AIza`)
/// and control characters from provider error text.
pub fn redact_sensitive_detail(detail: &str) -> String {
    use std::sync::OnceLock;
    static HEADER_OR_KV_RE: OnceLock<regex::Regex> = OnceLock::new();
    static BEARER_RE: OnceLock<regex::Regex> = OnceLock::new();
    static SK_RE: OnceLock<regex::Regex> = OnceLock::new();
    static AIZA_RE: OnceLock<regex::Regex> = OnceLock::new();
    static KEY_QUERY_RE: OnceLock<regex::Regex> = OnceLock::new();

    let header_re = HEADER_OR_KV_RE.get_or_init(|| {
        regex::Regex::new(
            r#"(?i)(x-goog-api-key|apikey|api_key|authorization)(\s*[:=]\s*["']?)([^&"'\s,;}\]]+)"#,
        )
        .expect("valid header redaction regex")
    });
    let key_query_re = KEY_QUERY_RE.get_or_init(|| {
        regex::Regex::new(r#"(?i)(\bkey=)([^&"'\s,;}\]]+)"#)
            .expect("valid key query redaction regex")
    });
    let bearer_re = BEARER_RE.get_or_init(|| {
        regex::Regex::new(r#"(?i)\b(bearer|basic)\s+([^"'\s,;}\]]+)"#)
            .expect("valid bearer redaction regex")
    });
    let sk_re = SK_RE.get_or_init(|| {
        regex::Regex::new(r"\bsk-[A-Za-z0-9_-]{9,}").expect("valid sk redaction regex")
    });
    let aiza_re = AIZA_RE.get_or_init(|| {
        regex::Regex::new(r"\bAIza[A-Za-z0-9_-]{8,}").expect("valid AIza redaction regex")
    });

    let normalized = detail.replace(['\r', '\n'], " ");
    let step1 = header_re.replace_all(&normalized, "${1}${2}<redacted>");
    let step2 = key_query_re.replace_all(&step1, "${1}<redacted>");
    let step3 = bearer_re.replace_all(&step2, "${1} <redacted>");
    let step4 = sk_re.replace_all(&step3, "sk-<redacted>");
    let step5 = aiza_re.replace_all(&step4, "AIza<redacted>");
    step5.chars().take(240).collect()
}

/// Translates HTTP/VLM failures into calm, user-friendly redacted messages.
pub fn format_friendly_vlm_error_message(status_code: Option<u16>, raw_detail: &str) -> String {
    let safe_detail = redact_sensitive_detail(raw_detail.trim());
    match status_code {
        Some(400) => {
            if safe_detail.is_empty() {
                "请求参数不被模型接口接受，请检查模型名称或图片格式。".to_string()
            } else {
                format!("请求参数有误（400）：{safe_detail}")
            }
        }
        Some(401) | Some(403) => "API 密钥无效或没有访问权限，请在设置中核对后重试。".to_string(),
        Some(404) => "未找到对应的模型或接口地址，请检查 Base URL 与模型名称。".to_string(),
        Some(413) => "图片体积过大，请降低清晰度档位或裁剪后重试。".to_string(),
        Some(429) => "请求过于频繁或额度已达上限，请稍后再试。".to_string(),
        Some(500..=599) => format!(
            "模型服务暂时繁忙（HTTP {}），请稍后重试。",
            status_code.unwrap_or(500)
        ),
        Some(code) => {
            if safe_detail.is_empty() {
                format!("识别请求失败（HTTP {code}），请稍后重试。")
            } else {
                format!("识别请求失败（HTTP {code}）：{safe_detail}")
            }
        }
        None => {
            let lower = safe_detail.to_ascii_lowercase();
            if lower.contains("timeout") || lower.contains("timed out") {
                "网络请求超时，请检查网络连接后重试。".to_string()
            } else if lower.contains("dns") || lower.contains("connect") {
                "无法连接到模型服务器，请检查网络或代理设置。".to_string()
            } else if safe_detail.is_empty() {
                "识图请求失败，请检查网络与模型配置后重试。".to_string()
            } else {
                format!("识图请求失败：{safe_detail}")
            }
        }
    }
}

pub fn build_openai_endpoint(base_url: &str) -> String {
    let cleaned = base_url.trim().trim_end_matches('/');
    let base = if cleaned.is_empty() {
        DEFAULT_OPENAI_BASE_URL
    } else {
        cleaned
    };
    if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    }
}

pub fn build_gemini_endpoint(base_url: &str, model: &str) -> String {
    let cleaned = base_url.trim().trim_end_matches('/');
    let base = if cleaned.is_empty() {
        DEFAULT_GEMINI_BASE_URL
    } else {
        cleaned
    };
    let trimmed_model = model.trim().trim_start_matches('/');
    let chosen_model = if trimmed_model.is_empty() {
        DEFAULT_GEMINI_MODEL
    } else {
        trimmed_model
    };
    let model_path = if chosen_model.contains('/') {
        chosen_model.to_string()
    } else {
        format!("models/{chosen_model}")
    };
    if base.contains(":generateContent") {
        return base.to_string();
    }
    let lower = base.to_ascii_lowercase();
    if lower.ends_with("/v1") || lower.ends_with("/v1beta") || lower.ends_with("/v1alpha") {
        format!("{base}/{model_path}:generateContent")
    } else {
        format!("{base}/v1beta/{model_path}:generateContent")
    }
}

fn format_prompt_with_slice(prompt: &str, slice: Option<FileSliceSpec>) -> String {
    match slice {
        Some(spec) => {
            let chunk_info = spec
                .chunk_index
                .map(|c| format!(", chunk {}", c + 1))
                .unwrap_or_default();
            format!(
                "[Document Slice: pages {}-{}{chunk_info}]\n{prompt}",
                spec.start_page, spec.end_page
            )
        }
        None => prompt.to_string(),
    }
}

fn is_retryable_status(status: u16) -> bool {
    status == 429 || (500..=599).contains(&status)
}

fn extract_gemini_text(json: &serde_json::Value) -> Option<String> {
    json.get("candidates")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|c| c.get("content"))
        .and_then(|c| c.get("parts"))
        .and_then(|p| p.as_array())
        .map(|parts| {
            parts
                .iter()
                .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("")
        })
        .filter(|s| !s.is_empty())
}

fn extract_openai_text(json: &serde_json::Value) -> Option<String> {
    let content = json
        .get("choices")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))?;
    if let Some(s) = content.as_str() {
        return Some(s.to_string());
    }
    if let Some(arr) = content.as_array() {
        let joined = arr
            .iter()
            .filter_map(|item| item.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join("");
        if !joined.is_empty() {
            return Some(joined);
        }
    }
    None
}

async fn execute_single_vlm_request(
    client: &Client,
    config: &VlmRequestConfig,
    req: VlmBatchImageRequest,
) -> VlmBatchItemResult {
    let start = Instant::now();
    let endpoint = match config.protocol {
        VlmProtocol::Gemini => build_gemini_endpoint(&config.base_url, &config.model),
        VlmProtocol::OpenAi => build_openai_endpoint(&config.base_url),
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&req.image_bytes);
    let mime = if req.mime_type.trim().is_empty() {
        "image/jpeg".to_string()
    } else {
        req.mime_type.trim().to_string()
    };
    let effective_prompt = format_prompt_with_slice(&req.prompt, req.file_slice);
    let max_retries = config.max_retries.min(4);

    let body = match config.protocol {
        VlmProtocol::Gemini => serde_json::json!({
            "contents": [{
                "parts": [
                    { "text": effective_prompt },
                    { "inline_data": { "mime_type": mime, "data": b64 } }
                ]
            }],
            "generationConfig": {
                "temperature": 0.1
            }
        }),
        VlmProtocol::OpenAi => {
            let model_name = if config.model.trim().is_empty() {
                "gpt-4o"
            } else {
                config.model.trim()
            };
            serde_json::json!({
                "model": model_name,
                "temperature": 0.1,
                "messages": [{
                    "role": "user",
                    "content": [
                        { "type": "text", "text": effective_prompt },
                        { "type": "image_url", "image_url": { "url": format!("data:{mime};base64,{b64}") } }
                    ]
                }]
            })
        }
    };

    for attempt in 0..=max_retries {
        let mut builder = client.post(&endpoint).json(&body);
        if !config.api_key.trim().is_empty() {
            match config.protocol {
                VlmProtocol::Gemini => {
                    builder = builder.header("x-goog-api-key", config.api_key.trim());
                }
                VlmProtocol::OpenAi => {
                    builder = builder.bearer_auth(config.api_key.trim());
                }
            }
        }

        let resp = match builder.send().await {
            Ok(r) => r,
            Err(err) => {
                if attempt < max_retries {
                    tokio::time::sleep(Duration::from_millis(800 * (1 << attempt))).await;
                    continue;
                }
                return VlmBatchItemResult {
                    request_id: req.request_id,
                    ok: false,
                    text: None,
                    error_message: Some(format_friendly_vlm_error_message(None, &err.to_string())),
                    status_code: None,
                    duration_ms: start.elapsed().as_millis() as u64,
                };
            }
        };

        let status = resp.status().as_u16();
        let retry_after_header = resp
            .headers()
            .get(RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);

        let raw_bytes = match crate::sync::read_response_bytes_bounded(
            resp,
            MAX_VLM_RESPONSE_BYTES,
            "VLM response",
        )
        .await
        {
            Ok(bytes) => bytes,
            Err(err) => {
                return VlmBatchItemResult {
                    request_id: req.request_id,
                    ok: false,
                    text: None,
                    error_message: Some(format_friendly_vlm_error_message(
                        Some(status),
                        &err.to_string(),
                    )),
                    status_code: Some(status),
                    duration_ms: start.elapsed().as_millis() as u64,
                };
            }
        };
        let raw_body = String::from_utf8_lossy(&raw_bytes);
        if (200..300).contains(&status) {
            let parsed_json: Result<serde_json::Value, _> = serde_json::from_str(&raw_body);
            let extracted = match parsed_json {
                Ok(val) => match config.protocol {
                    VlmProtocol::Gemini => extract_gemini_text(&val),
                    VlmProtocol::OpenAi => extract_openai_text(&val),
                },
                Err(_) => None,
            };
            return match extracted {
                Some(text) => VlmBatchItemResult {
                    request_id: req.request_id,
                    ok: true,
                    text: Some(text),
                    error_message: None,
                    status_code: Some(status),
                    duration_ms: start.elapsed().as_millis() as u64,
                },
                None => VlmBatchItemResult {
                    request_id: req.request_id,
                    ok: false,
                    text: None,
                    error_message: Some(format_friendly_vlm_error_message(
                        Some(status),
                        "Model response missing text content",
                    )),
                    status_code: Some(status),
                    duration_ms: start.elapsed().as_millis() as u64,
                },
            };
        }

        if is_retryable_status(status) && attempt < max_retries {
            let wait_ms = retry_after_header
                .as_deref()
                .and_then(|h| parse_retry_after_header_ms(h, now_epoch_ms()))
                .unwrap_or(if attempt == 0 { 1000 } else { 2500 });
            tokio::time::sleep(Duration::from_millis(wait_ms)).await;
            continue;
        }

        return VlmBatchItemResult {
            request_id: req.request_id,
            ok: false,
            text: None,
            error_message: Some(format_friendly_vlm_error_message(Some(status), &raw_body)),
            status_code: Some(status),
            duration_ms: start.elapsed().as_millis() as u64,
        };
    }

    VlmBatchItemResult {
        request_id: req.request_id,
        ok: false,
        text: None,
        error_message: Some(format_friendly_vlm_error_message(None, "Retries exhausted")),
        status_code: None,
        duration_ms: start.elapsed().as_millis() as u64,
    }
}

/// Validates VLM base URL (enforcing HTTPS for non-local/LAN endpoints) and runs a bounded
/// concurrent batch across Gemini or OpenAI-compatible endpoints.
pub fn run_vlm_batch_blocking(
    config: &VlmRequestConfig,
    requests: Vec<VlmBatchImageRequest>,
) -> Result<Vec<VlmBatchItemResult>, CoreError> {
    validate_vlm_model_name(&config.model)?;
    let base_url_check = if config.base_url.trim().is_empty() {
        match config.protocol {
            VlmProtocol::Gemini => DEFAULT_GEMINI_BASE_URL,
            VlmProtocol::OpenAi => DEFAULT_OPENAI_BASE_URL,
        }
    } else {
        config.base_url.trim()
    };
    if !is_allowed_sync_url_str(base_url_check) {
        return Err(CoreError::Security {
            message: "VLM endpoint must use https:// (http:// only allowed on localhost/LAN)"
                .to_string(),
        });
    }
    if requests.is_empty() {
        return Ok(Vec::new());
    }

    let timeout_secs = config.timeout_secs.clamp(5, 180) as u64;
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| CoreError::Network {
            message: format!("Failed to initialize VLM HTTP client: {e}"),
        })?;

    let concurrency = config.max_concurrency.clamp(1, 8) as usize;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(2.max(concurrency.min(4)))
        .build()
        .map_err(|e| CoreError::Vlm {
            message: format!("Failed to initialize async runtime: {e}"),
        })?;

    let base_url_owned = base_url_check.to_string();
    rt.block_on(async move {
        crate::sync::validate_outbound_url_dns(&base_url_owned).await?;

        let sem = Arc::new(Semaphore::new(concurrency));
        let mut handles = Vec::with_capacity(requests.len());

        for req in requests {
            let permit = Arc::clone(&sem);
            let client_cl = client.clone();
            let cfg_cl = config.clone();
            handles.push(tokio::spawn(async move {
                let _guard = permit.acquire_owned().await.ok();
                execute_single_vlm_request(&client_cl, &cfg_cl, req).await
            }));
        }

        let mut results = Vec::with_capacity(handles.len());
        for handle in handles {
            if let Ok(res) = handle.await {
                results.push(res);
            }
        }
        Ok(results)
    })
}
