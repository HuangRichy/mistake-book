use regex::{Captures, Regex};
use std::sync::LazyLock;

static DATA_URL_BASE64_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)data:[^\s,\x22'<>]*;base64,[A-Za-z0-9+/=_-]+").unwrap());

static URL_CRED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(https?://)([^/\s:@]+:[^/\s@]*@)").unwrap());

static SK_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bsk-[A-Za-z0-9_-]+").unwrap());

static BEARER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(Bearer)\s+([A-Za-z0-9._~+/=-]+)").unwrap());

static BASIC_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(Basic)\s+([A-Za-z0-9+/=]+)").unwrap());

static JSON_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)("[A-Za-z0-9_-]*(?:api[_-]?key|password|token|secret|cookie|dsid|x-apple-[A-Za-z0-9-]+)"\s*:\s*")([^"]*)(")"#,
    )
    .unwrap()
});

static COOKIE_HEADER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(\b(?:set-cookie|cookie)\s*[=:]\s*)([^\r\n]+)").unwrap());

static X_APPLE_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(\b(?:x-apple-[a-z0-9-]+|dsid)\s*[=:]\s*)([^\r\n;]+)").unwrap()
});

static KV_SECRET_QUOTED_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(\b[A-Za-z0-9_-]*(?:api[_-]?key|password|token|secret|cookie|dsid)\s*[=:]\s*)(["'])([^\r\n"']*)(["'])"#,
    )
    .unwrap()
});

static KV_SECRET_UNQUOTED_PASSWORD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(\b[A-Za-z0-9_-]*password\s*[=:]\s*)([^\r\n,;&"'\}\]]+)"#).unwrap()
});

static KV_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(\b[A-Za-z0-9_-]*(?:api[_-]?key|password|token|secret|cookie|dsid)\s*[=:]\s*)(["']?)([^\s&"',;}\]]+)(["']?)"#,
    )
    .unwrap()
});

static EMAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b").unwrap());

// Matches both backslash and forward-slash Windows build paths, POSIX runner paths, and cargo registry paths.
static BUILD_PATH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(?:[A-Za-z]:(?:\\{1,2}|/)(?:Users(?:\\{1,2}|/)runneradmin|a)(?:\\{1,2}|/)[^\s"'`<>()]*|/(?:home|Users)/runner/[^\s"'`<>()]*|(?:~/)?\.cargo[\\/]+registry[\\/]+[^\s"'`<>()]*)"#,
    )
    .unwrap()
});

static HOME_DIR_POSIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"/(Users|home)/([^/\s\x22'`<>()]+)").unwrap());

// Matches C:\Users\name, C:\\Users\\name, and forward-slash C:/Users/name
static HOME_DIR_WIN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)([A-Za-z]:(?:\\{1,2}|/)Users(?:\\{1,2}|/))([^\\/\s"'`<>()]+)"#).unwrap()
});

static FILE_EXT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.[A-Za-z0-9]+(?::\d+(?::\d+)?)?$").unwrap());

fn is_base64_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')
}

fn is_base64_boundary(b: u8) -> bool {
    !(b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'_' | b'.' | b'-'))
}

fn redact_long_base64(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;

    while i < bytes.len() {
        let prev_ok = i == 0 || is_base64_boundary(bytes[i - 1]);
        if prev_ok && is_base64_char(bytes[i]) {
            let mut j = i;
            let mut body_len = 0usize;
            while j < bytes.len()
                && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'+' || bytes[j] == b'/')
            {
                j += 1;
                body_len += 1;
            }
            let mut pad = 0usize;
            while j < bytes.len() && bytes[j] == b'=' && pad < 2 {
                j += 1;
                pad += 1;
            }
            let next_ok = j == bytes.len() || is_base64_boundary(bytes[j]);
            if body_len >= 121 && next_ok {
                let seg = &input[i..j];
                let is_posix_path = seg.starts_with("/home/")
                    || seg.starts_with("/Users/")
                    || seg.starts_with("/usr/")
                    || seg.starts_with("/var/")
                    || seg.starts_with("/tmp/")
                    || seg.starts_with("/opt/")
                    || seg.starts_with("/root/");
                if is_posix_path {
                    out.push_str(seg);
                } else {
                    out.push_str("[REDACTED_BASE64]");
                }
                i = j;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn fold_build_path(raw: &str) -> String {
    let last = raw.split(['\\', '/']).rfind(|part| !part.is_empty());
    if let Some(name) = last
        && FILE_EXT_RE.is_match(name)
    {
        return format!("[BUILD_PATH]/{name}");
    }
    "[BUILD_PATH]".to_string()
}

/// Redacts multi-segment `Cookie:` / `Set-Cookie:` headers including folded continuation lines.
fn redact_cookie_headers_multiline(input: &str) -> String {
    let mut out_lines: Vec<String> = Vec::new();
    let mut in_cookie_continuation = false;

    for line in input.split('\n') {
        let has_cr = line.ends_with('\r');
        let clean = if has_cr {
            &line[..line.len() - 1]
        } else {
            line
        };
        let ending = if has_cr { "\r" } else { "" };

        if in_cookie_continuation {
            let trimmed_start = clean.trim_start();
            let looks_like_continuation = (clean.starts_with(' ') || clean.starts_with('\t'))
                && !trimmed_start.is_empty()
                && !trimmed_start.contains(": ")
                && (trimmed_start.contains('=') || trimmed_start.contains(';'));
            if looks_like_continuation {
                out_lines.push(format!("  [REDACTED]{ending}"));
                continue;
            }
            in_cookie_continuation = false;
        }

        if COOKIE_HEADER_RE.is_match(clean) {
            let replaced = COOKIE_HEADER_RE.replace_all(clean, |caps: &Captures| {
                let prefix = &caps[1];
                let value = caps[2].trim();
                if value == "[REDACTED]" {
                    format!("{prefix}{value}")
                } else {
                    format!("{prefix}[REDACTED]")
                }
            });
            out_lines.push(format!("{replaced}{ending}"));
            in_cookie_continuation = true;
        } else {
            out_lines.push(format!("{clean}{ending}"));
        }
    }

    out_lines.join("\n")
}

/// Redacts tokens, cookies (including multi-segment / folded headers), Apple ID headers,
/// emails, URL credentials, base64 payloads, build paths, and home directories (POSIX & Windows
/// with both backslash and forward-slash separators).
pub fn redact_sensitive_text(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }

    let mut text = DATA_URL_BASE64_RE
        .replace_all(raw, "[REDACTED_BASE64]")
        .into_owned();
    text = URL_CRED_RE.replace_all(&text, "${1}***@").into_owned();
    text = redact_long_base64(&text);

    text = SK_KEY_RE.replace_all(&text, "[REDACTED]").into_owned();
    text = BEARER_RE
        .replace_all(&text, |caps: &Captures| {
            let scheme = &caps[1];
            let val = &caps[2];
            if val == "[REDACTED]" {
                format!("{scheme} {val}")
            } else {
                format!("{scheme} [REDACTED]")
            }
        })
        .into_owned();
    text = BASIC_RE
        .replace_all(&text, |caps: &Captures| {
            let scheme = &caps[1];
            let val = &caps[2];
            if val == "[REDACTED]" {
                format!("{scheme} {val}")
            } else {
                format!("{scheme} [REDACTED]")
            }
        })
        .into_owned();

    text = JSON_SECRET_RE
        .replace_all(&text, |caps: &Captures| {
            let prefix = &caps[1];
            let val = &caps[2];
            let suffix = &caps[3];
            if val == "[REDACTED]" {
                format!("{prefix}{val}{suffix}")
            } else {
                format!("{prefix}[REDACTED]{suffix}")
            }
        })
        .into_owned();

    text = redact_cookie_headers_multiline(&text);

    text = X_APPLE_HEADER_RE
        .replace_all(&text, |caps: &Captures| {
            let prefix = &caps[1];
            let val = caps[2].trim();
            if val == "[REDACTED]" {
                format!("{prefix}{val}")
            } else {
                format!("{prefix}[REDACTED]")
            }
        })
        .into_owned();

    text = KV_SECRET_QUOTED_RE
        .replace_all(&text, |caps: &Captures| {
            let prefix = &caps[1];
            let q1 = &caps[2];
            let val = &caps[3];
            let q2 = &caps[4];
            if q1 != q2 || val == "[REDACTED]" {
                caps[0].to_string()
            } else {
                format!("{prefix}{q1}[REDACTED]{q2}")
            }
        })
        .into_owned();

    text = KV_SECRET_UNQUOTED_PASSWORD_RE
        .replace_all(&text, |caps: &Captures| {
            let prefix = &caps[1];
            let val = caps[2].trim();
            if val.starts_with('"') || val.starts_with('\'') || val == "[REDACTED]" {
                caps[0].to_string()
            } else {
                format!("{prefix}[REDACTED]")
            }
        })
        .into_owned();

    text = KV_SECRET_RE
        .replace_all(&text, |caps: &Captures| {
            let prefix = &caps[1];
            let q1 = &caps[2];
            let val = &caps[3];
            let q2 = &caps[4];
            if q1 != q2 || val == "[REDACTED]" {
                caps[0].to_string()
            } else {
                format!("{prefix}{q1}[REDACTED]{q2}")
            }
        })
        .into_owned();

    text = EMAIL_RE.replace_all(&text, "***@***").into_owned();
    text = BUILD_PATH_RE
        .replace_all(&text, |caps: &Captures| fold_build_path(&caps[0]))
        .into_owned();
    text = HOME_DIR_POSIX_RE
        .replace_all(&text, "/${1}/***")
        .into_owned();
    text = HOME_DIR_WIN_RE.replace_all(&text, "${1}***").into_owned();

    text
}

/// Translates low-level Apple/sideload/usbmuxd errors into concise, redacted Chinese messages.
pub fn humanize_sideload_error(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("maximum number of installed apps")
        || lower.contains("3 active")
        || lower.contains("max installed apps")
        || (lower.contains("free provisioning") && lower.contains("3"))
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
    if lower.contains("bad credentials")
        || lower.contains("your apple id or password was incorrect")
        || lower.contains("-20101")
        || lower.contains("-22406")
    {
        return "Apple ID 或密码不正确，请核对后重新输入。".into();
    }
    if lower.contains("account has been locked") || lower.contains("-20209") {
        return "该 Apple ID 已被苹果临时锁定，请前往 iforgot.apple.com 解锁后再登录。".into();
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
        let safe = redact_sensitive_text(raw);
        return format!("操作超时，请检查网络连接与数据线连接后重试。（详情：{safe}）");
    }
    redact_sensitive_text(raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_multi_segment_and_folded_cookie_headers() {
        let raw = "Request failed:\nCookie: session=abc123; dsid=998877; myacinfo=secret_val\r\n  x_extra=more_secret; path=/\nSet-Cookie: a=1; b=2; HttpOnly; Secure\nNext: ok";
        let out = redact_sensitive_text(raw);
        assert!(!out.contains("abc123"), "output was: {out}");
        assert!(!out.contains("998877"), "output was: {out}");
        assert!(!out.contains("secret_val"), "output was: {out}");
        assert!(!out.contains("more_secret"), "output was: {out}");
        assert!(!out.contains("a=1"), "output was: {out}");
        assert!(out.contains("Cookie: [REDACTED]"));
        assert!(out.contains("Set-Cookie: [REDACTED]"));
        assert!(out.contains("Next: ok"));
    }

    #[test]
    fn redacts_forward_slash_and_backslash_windows_user_paths() {
        let raw = r"Failed reading C:/Users/Alice/Documents/file.ipa and C:\Users\Bob\Desktop\x.plist and C:\\Users\\Carol\\a.txt and /Users/Dave/file";
        let out = redact_sensitive_text(raw);
        assert!(!out.contains("Alice"), "output was: {out}");
        assert!(!out.contains("Bob"), "output was: {out}");
        assert!(!out.contains("Carol"), "output was: {out}");
        assert!(!out.contains("Dave"), "output was: {out}");
        assert!(out.contains("C:/Users/***"));
        assert!(out.contains(r"C:\Users\***"));
        assert!(out.contains("/Users/***"));
    }

    #[test]
    fn redacts_build_paths_with_forward_and_back_slashes() {
        let raw = r"at C:/Users/runneradmin/work/mistake-book/src/main.rs:42:5 and C:/a/mistake-book/mistake-book/src/lib.rs:10 and C:\a\repo\mod.rs:3 and /home/runner/.cargo/registry/src/foo.rs";
        let out = redact_sensitive_text(raw);
        assert!(!out.contains("runneradmin"), "output was: {out}");
        assert!(!out.contains("C:/a/"), "output was: {out}");
        assert!(!out.contains(r"C:\a\"), "output was: {out}");
        assert!(!out.contains("/home/runner/"), "output was: {out}");
        assert!(
            out.contains("[BUILD_PATH]/main.rs:42:5"),
            "output was: {out}"
        );
        assert!(out.contains("[BUILD_PATH]/lib.rs:10"), "output was: {out}");
        assert!(out.contains("[BUILD_PATH]/mod.rs:3"), "output was: {out}");
    }

    #[test]
    fn redacts_secrets_emails_urls_and_base64() {
        let long_b64 = "A".repeat(140);
        let raw = format!(
            "https://alice:hunter2@example.com/path sk-test123456 Bearer eyJhbGciOiJ test@apple.com {{\"api_key\":\"xyz999\",\"password\":\"pw\"}} x-apple-gs-token: secret_gs; payload={long_b64}"
        );
        let out = redact_sensitive_text(&raw);
        assert!(!out.contains("hunter2"));
        assert!(!out.contains("sk-test123456"));
        assert!(!out.contains("eyJhbGciOiJ"));
        assert!(!out.contains("test@apple.com"));
        assert!(!out.contains("xyz999"));
        assert!(!out.contains("pw"));
        assert!(!out.contains("secret_gs"));
        assert!(!out.contains(&long_b64));
        assert!(out.contains("[REDACTED_BASE64]"));
        assert!(out.contains("***@***"));
    }

    #[test]
    fn humanizes_common_apple_errors_with_redaction() {
        assert!(
            humanize_sideload_error("maximum number of certificates 7460")
                .contains("开发证书数量已达上限")
        );
        assert!(
            humanize_sideload_error("Your Apple ID or password was incorrect (-20101)")
                .contains("不正确")
        );
        assert!(humanize_sideload_error("PasswordProtected").contains("锁屏"));
        let timeout_msg =
            humanize_sideload_error("timed out contacting https://user:secret@example.com");
        assert!(timeout_msg.contains("操作超时"));
        assert!(!timeout_msg.contains("secret"));
    }
}
