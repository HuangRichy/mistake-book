use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WindowsDriverHealth {
    pub platform: String,
    pub is_windows: bool,
    pub service_status: String,
    pub apple_devices_installed: bool,
    pub itunes_installed: bool,
    pub usbmuxd_pipe_exists: bool,
    pub firewall_status: String,
    pub overall_ok: bool,
    pub issues: Vec<String>,
    pub recommendations: Vec<String>,
}

/// Inspects Apple Mobile Device Service / Apple Devices, `\\.\pipe\usbmuxd`, and firewall status
/// on Windows. On macOS/Linux, gracefully returns a non-Windows report with `overall_ok: true`.
#[cfg(target_os = "windows")]
pub fn check_windows_driver_health() -> WindowsDriverHealth {
    use std::path::Path;
    use std::process::Command;

    let mut issues = Vec::new();
    let mut recommendations = Vec::new();

    // 1. Check Apple Mobile Device Service via sc.exe
    let service_status = match Command::new("sc")
        .args(["query", "Apple Mobile Device Service"])
        .output()
    {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if stdout.contains("RUNNING") {
                "running".to_string()
            } else if stdout.contains("STOPPED") {
                issues.push("Apple Mobile Device Service 已安装但当前未运行。".into());
                recommendations.push(
                    "以管理员身份启动服务：net start \"Apple Mobile Device Service\"。".into(),
                );
                "stopped".to_string()
            } else if stdout.contains("START_PENDING") {
                "starting".to_string()
            } else if out.status.code() == Some(1060) || stdout.contains("1060") {
                "missing".to_string()
            } else {
                "unknown".to_string()
            }
        }
        Err(_) => "unknown".to_string(),
    };

    // 2. Detect Apple Devices (Microsoft Store) and classic iTunes installations
    let apple_devices_installed = Command::new("powershell")
        .args([
            "-NoProfile",
            "-Command",
            "if (Get-AppxPackage -Name 'AppleInc.AppleDevices' -ErrorAction SilentlyContinue) { 'YES' } else { 'NO' }",
        ])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().eq_ignore_ascii_case("YES"))
        .unwrap_or(false);

    let itunes_installed = [
        r"C:\Program Files\iTunes\iTunes.exe",
        r"C:\Program Files (x86)\iTunes\iTunes.exe",
        r"C:\Program Files\Common Files\Apple\Mobile Device Support\AppleMobileDeviceService.exe",
        r"C:\Program Files (x86)\Common Files\Apple\Mobile Device Support\AppleMobileDeviceService.exe",
    ]
    .iter()
    .any(|p| Path::new(p).exists());

    // 3. Check \\.\pipe\usbmuxd named pipe (or TCP port 27015 fallback)
    let usbmuxd_pipe_exists = Path::new(r"\\.\pipe\usbmuxd").exists()
        || std::net::TcpStream::connect_timeout(
            &"127.0.0.1:27015".parse().unwrap(),
            std::time::Duration::from_millis(250),
        )
        .is_ok();

    if !apple_devices_installed && !itunes_installed && service_status == "missing" {
        issues.push("未检测到 Apple 设备驱动（Apple Devices 或 iTunes）。".into());
        recommendations.push("请从 Microsoft Store 安装「Apple 设备」(Apple Devices)，或安装苹果官网版 iTunes（二者二选一，请勿混装）。".into());
    } else if apple_devices_installed && itunes_installed {
        issues.push("同时检测到 Apple Devices 与 iTunes，可能会导致驱动冲突。".into());
        recommendations
            .push("建议卸载其中一个，仅保留「Apple 设备」(Apple Devices) 或官网版 iTunes。".into());
    }

    if !usbmuxd_pipe_exists {
        issues.push(r"未检测到 usbmuxd 通信通道（\\.\pipe\usbmuxd 或 127.0.0.1:27015）。".into());
        recommendations
            .push("请重启电脑或重启 Apple Mobile Device Service 后重新插拔 iPhone。".into());
    }

    // 4. Inspect Windows Firewall state
    let firewall_status = match Command::new("netsh")
        .args(["advfirewall", "show", "allprofiles", "state"])
        .output()
    {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).to_ascii_uppercase();
            if stdout.contains("ON") {
                "enabled".to_string()
            } else if stdout.contains("OFF") {
                "disabled".to_string()
            } else {
                "unknown".to_string()
            }
        }
        Err(_) => "unknown".to_string(),
    };

    if firewall_status == "enabled" {
        recommendations.push("如使用 Wi-Fi 无线续签，请确保 Windows 防火墙允许 mDNS/UDP 5353 与 MistakeBook Setup 局域网通信。".into());
    }

    let overall_ok = usbmuxd_pipe_exists
        && (service_status == "running" || apple_devices_installed)
        && !(apple_devices_installed && itunes_installed);

    WindowsDriverHealth {
        platform: "windows".to_string(),
        is_windows: true,
        service_status,
        apple_devices_installed,
        itunes_installed,
        usbmuxd_pipe_exists,
        firewall_status,
        overall_ok,
        issues,
        recommendations,
    }
}

#[cfg(not(target_os = "windows"))]
pub fn check_windows_driver_health() -> WindowsDriverHealth {
    WindowsDriverHealth {
        platform: std::env::consts::OS.to_string(),
        is_windows: false,
        service_status: "not_applicable".to_string(),
        apple_devices_installed: false,
        itunes_installed: false,
        usbmuxd_pipe_exists: false,
        firewall_status: "not_applicable".to_string(),
        overall_ok: true,
        issues: Vec::new(),
        recommendations: vec![if cfg!(target_os = "macos") {
            "macOS 内置 usbmuxd 与设备驱动，无需额外安装 Apple Devices 或 iTunes。".to_string()
        } else {
            "当前非 Windows 平台，Windows 驱动体检仅在 Windows 上执行。".to_string()
        }],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_windows_driver_health_reports_gracefully() {
        let report = check_windows_driver_health();
        if !cfg!(target_os = "windows") {
            assert!(!report.is_windows);
            assert!(report.overall_ok);
            assert_eq!(report.service_status, "not_applicable");
            assert_eq!(report.firewall_status, "not_applicable");
            assert!(report.issues.is_empty());
        }
    }
}
