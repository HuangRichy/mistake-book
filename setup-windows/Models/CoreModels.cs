using System.Text.Json.Serialization;

namespace MistakeBook.Setup.Models;

public sealed class CoreEnvelope<T>
{
    [JsonPropertyName("ok")]
    public bool Ok { get; set; }

    [JsonPropertyName("data")]
    public T? Data { get; set; }

    [JsonPropertyName("error")]
    public CoreError? Error { get; set; }
}

public sealed class CoreError
{
    [JsonPropertyName("kind")]
    public string Kind { get; set; } = "message";

    [JsonPropertyName("message")]
    public string Message { get; set; } = string.Empty;
}

public sealed class AppInfoDto
{
    [JsonPropertyName("version")]
    public string Version { get; set; } = "0.4.2-beta.2";

    [JsonPropertyName("os")]
    public string Os { get; set; } = "windows";

    [JsonPropertyName("arch")]
    public string Arch { get; set; } = "x86_64";

    [JsonPropertyName("data_dir")]
    public string DataDir { get; set; } = string.Empty;

    [JsonPropertyName("backup_dir")]
    public string BackupDir { get; set; } = string.Empty;

    [JsonPropertyName("repo")]
    public string Repo { get; set; } = "HuangRichy/mistake-book";

    [JsonPropertyName("bundle_id")]
    public string BundleId { get; set; } = "com.local.mistakebook";

    [JsonPropertyName("default_anisette_url")]
    public string DefaultAnisetteUrl { get; set; } = string.Empty;
}

public sealed class PhoneDto
{
    [JsonPropertyName("udid")]
    public string Udid { get; set; } = string.Empty;

    [JsonPropertyName("name")]
    public string Name { get; set; } = string.Empty;

    [JsonPropertyName("ios")]
    public string Ios { get; set; } = string.Empty;

    [JsonPropertyName("connection")]
    public string Connection { get; set; } = "USB";

    [JsonPropertyName("has_usb")]
    public bool HasUsb { get; set; }

    [JsonPropertyName("has_wifi")]
    public bool HasWifi { get; set; }

    [JsonPropertyName("supports_wireless_renew")]
    public bool SupportsWirelessRenew { get; set; }

    [JsonPropertyName("paired")]
    public bool Paired { get; set; }

    [JsonPropertyName("locked")]
    public bool Locked { get; set; }

    [JsonPropertyName("expires_at")]
    public long? ExpiresAt { get; set; }

    [JsonPropertyName("hours_remaining")]
    public long? HoursRemaining { get; set; }

    [JsonPropertyName("needs_renewal_reminder")]
    public bool NeedsRenewalReminder { get; set; }

    [JsonPropertyName("last_backup_at")]
    public long? LastBackupAt { get; set; }
}

public sealed class AccountDto
{
    [JsonPropertyName("signed_in")]
    public bool SignedIn { get; set; }

    [JsonPropertyName("apple_id")]
    public string? AppleId { get; set; }
}

public sealed class ReleaseDto
{
    [JsonPropertyName("tag")]
    public string Tag { get; set; } = string.Empty;

    [JsonPropertyName("name")]
    public string Name { get; set; } = string.Empty;

    [JsonPropertyName("asset_name")]
    public string AssetName { get; set; } = string.Empty;

    [JsonPropertyName("size")]
    public ulong Size { get; set; }

    [JsonPropertyName("sha256_official")]
    public bool Sha256Official { get; set; }
}

public sealed class AppSettingsDto
{
    [JsonPropertyName("github_mirror")]
    public string GithubMirror { get; set; } = string.Empty;

    [JsonPropertyName("anisette_url")]
    public string AnisetteUrl { get; set; } = string.Empty;

    [JsonPropertyName("update_channel")]
    public string UpdateChannel { get; set; } = "snapshot";

    [JsonPropertyName("auto_check_updates")]
    public bool AutoCheckUpdates { get; set; } = true;

    [JsonPropertyName("ignored_setup_version")]
    public string? IgnoredSetupVersion { get; set; }

    [JsonPropertyName("auto_backup_enabled")]
    public bool AutoBackupEnabled { get; set; } = true;

    [JsonPropertyName("expiry_reminders_enabled")]
    public bool ExpiryRemindersEnabled { get; set; } = true;

    [JsonPropertyName("backdrop_mode")]
    public string? BackdropMode { get; set; }
}

public sealed class DeviceRecordDto
{
    [JsonPropertyName("udid")]
    public string Udid { get; set; } = string.Empty;

    [JsonPropertyName("phone_name")]
    public string PhoneName { get; set; } = string.Empty;

    [JsonPropertyName("ios")]
    public string Ios { get; set; } = string.Empty;

    [JsonPropertyName("apple_id")]
    public string AppleId { get; set; } = string.Empty;

    [JsonPropertyName("release_tag")]
    public string ReleaseTag { get; set; } = string.Empty;

    [JsonPropertyName("signed_at")]
    public long SignedAt { get; set; }

    [JsonPropertyName("expires_at")]
    public long ExpiresAt { get; set; }

    [JsonPropertyName("paid_team")]
    public bool PaidTeam { get; set; }

    [JsonPropertyName("pairing_injected")]
    public bool PairingInjected { get; set; }

    [JsonPropertyName("installed_bundle_id")]
    public string? InstalledBundleId { get; set; }

    [JsonPropertyName("last_connection")]
    public string? LastConnection { get; set; }

    [JsonPropertyName("last_backup_at")]
    public long? LastBackupAt { get; set; }
}

public sealed class ExpiryReminderDto
{
    [JsonPropertyName("udid")]
    public string Udid { get; set; } = string.Empty;

    [JsonPropertyName("phone_name")]
    public string PhoneName { get; set; } = string.Empty;

    [JsonPropertyName("expires_at")]
    public long ExpiresAt { get; set; }

    [JsonPropertyName("seconds_remaining")]
    public long SecondsRemaining { get; set; }

    [JsonPropertyName("hours_remaining")]
    public long HoursRemaining { get; set; }

    [JsonPropertyName("expired")]
    public bool Expired { get; set; }

    [JsonPropertyName("due_soon")]
    public bool DueSoon { get; set; }

    [JsonPropertyName("paid_team")]
    public bool PaidTeam { get; set; }
}

public sealed class LocalBackupDto
{
    [JsonPropertyName("id")]
    public string Id { get; set; } = string.Empty;

    [JsonPropertyName("device_name")]
    public string DeviceName { get; set; } = string.Empty;

    [JsonPropertyName("file_name")]
    public string FileName { get; set; } = string.Empty;

    [JsonPropertyName("path")]
    public string Path { get; set; } = string.Empty;

    [JsonPropertyName("created_at")]
    public long CreatedAt { get; set; }

    [JsonPropertyName("size")]
    public ulong Size { get; set; }

    [JsonPropertyName("sha256")]
    public string Sha256 { get; set; } = string.Empty;

    [JsonPropertyName("question_count")]
    public ulong? QuestionCount { get; set; }

    [JsonPropertyName("app_version")]
    public string? AppVersion { get; set; }
}

public sealed class AutoBackupPullResultDto
{
    [JsonPropertyName("status")]
    public string Status { get; set; } = "skipped_missing";

    [JsonPropertyName("udid")]
    public string Udid { get; set; } = string.Empty;

    [JsonPropertyName("device_name")]
    public string DeviceName { get; set; } = string.Empty;

    [JsonPropertyName("backup")]
    public LocalBackupDto? Backup { get; set; }
}

public sealed class WindowsDriverHealthDto
{
    [JsonPropertyName("platform")]
    public string Platform { get; set; } = "windows";

    [JsonPropertyName("is_windows")]
    public bool IsWindows { get; set; }

    [JsonPropertyName("service_status")]
    public string ServiceStatus { get; set; } = "unknown";

    [JsonPropertyName("apple_devices_installed")]
    public bool AppleDevicesInstalled { get; set; }

    [JsonPropertyName("itunes_installed")]
    public bool ItunesInstalled { get; set; }

    [JsonPropertyName("usbmuxd_pipe_exists")]
    public bool UsbmuxdPipeExists { get; set; }

    [JsonPropertyName("firewall_status")]
    public string FirewallStatus { get; set; } = "unknown";

    [JsonPropertyName("overall_ok")]
    public bool OverallOk { get; set; }

    [JsonPropertyName("issues")]
    public List<string> Issues { get; set; } = new();

    [JsonPropertyName("recommendations")]
    public List<string> Recommendations { get; set; } = new();
}

public sealed class ProgressEventDto
{
    [JsonPropertyName("source")]
    public string Source { get; set; } = string.Empty;

    [JsonPropertyName("text")]
    public string Text { get; set; } = string.Empty;

    [JsonPropertyName("pct")]
    public uint Pct { get; set; }
}

public sealed class TwoFactorEventDto
{
    [JsonPropertyName("nonce")]
    public ulong Nonce { get; set; }

    [JsonPropertyName("sms")]
    public bool Sms { get; set; }

    [JsonPropertyName("hint")]
    public string Hint { get; set; } = string.Empty;

    [JsonPropertyName("last_error")]
    public string? LastError { get; set; }
}

public sealed class CertItemDto
{
    [JsonPropertyName("serial_number")]
    public string SerialNumber { get; set; } = string.Empty;

    [JsonPropertyName("name")]
    public string Name { get; set; } = string.Empty;

    [JsonPropertyName("machine_name")]
    public string MachineName { get; set; } = string.Empty;

    [JsonPropertyName("expiration_date")]
    public string ExpirationDate { get; set; } = string.Empty;
}

public sealed class CertRevokeEventDto
{
    [JsonPropertyName("nonce")]
    public ulong Nonce { get; set; }

    [JsonPropertyName("certs")]
    public List<CertItemDto> Certs { get; set; } = new();
}

public sealed class PushRestoreResultDto
{
    [JsonPropertyName("udid")]
    public string Udid { get; set; } = string.Empty;

    [JsonPropertyName("bundle_id")]
    public string BundleId { get; set; } = string.Empty;

    [JsonPropertyName("sandbox_path")]
    public string SandboxPath { get; set; } = string.Empty;

    [JsonPropertyName("size")]
    public ulong Size { get; set; }

    [JsonPropertyName("sha256")]
    public string Sha256 { get; set; } = string.Empty;
}

public sealed class DesktopSelfUpdateInfoDto
{
    [JsonPropertyName("has_update")]
    public bool HasUpdate { get; set; }

    [JsonPropertyName("current_version")]
    public string CurrentVersion { get; set; } = string.Empty;

    [JsonPropertyName("latest_version")]
    public string LatestVersion { get; set; } = string.Empty;

    [JsonPropertyName("tag")]
    public string Tag { get; set; } = string.Empty;

    [JsonPropertyName("channel")]
    public string Channel { get; set; } = "snapshot";

    [JsonPropertyName("asset_name")]
    public string AssetName { get; set; } = string.Empty;

    [JsonPropertyName("download_url")]
    public string DownloadUrl { get; set; } = string.Empty;

    [JsonPropertyName("size_bytes")]
    public ulong SizeBytes { get; set; }

    [JsonPropertyName("sha256")]
    public string? Sha256 { get; set; }

    [JsonPropertyName("sha256_official")]
    public bool Sha256Official { get; set; }

    [JsonPropertyName("release_notes")]
    public string ReleaseNotes { get; set; } = string.Empty;

    [JsonPropertyName("release_url")]
    public string ReleaseUrl { get; set; } = string.Empty;

    [JsonPropertyName("is_prerelease")]
    public bool IsPrerelease { get; set; }
}

public sealed class DesktopUpdateDownloadResultDto
{
    [JsonPropertyName("file_path")]
    public string FilePath { get; set; } = string.Empty;

    [JsonPropertyName("file_name")]
    public string FileName { get; set; } = string.Empty;

    [JsonPropertyName("sha256")]
    public string Sha256 { get; set; } = string.Empty;

    [JsonPropertyName("size_bytes")]
    public ulong SizeBytes { get; set; }
}

public sealed class DesktopUpdateProgressEventDto
{
    [JsonPropertyName("percent")]
    public uint Percent { get; set; }

    [JsonPropertyName("downloaded_bytes")]
    public ulong DownloadedBytes { get; set; }

    [JsonPropertyName("total_bytes")]
    public ulong TotalBytes { get; set; }

    [JsonPropertyName("stage")]
    public string Stage { get; set; } = "downloading";

    [JsonPropertyName("message")]
    public string Message { get; set; } = string.Empty;
}
