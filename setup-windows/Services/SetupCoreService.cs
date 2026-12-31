using System.Text.Json;
using MistakeBook.Setup.Interop;
using MistakeBook.Setup.Models;

namespace MistakeBook.Setup.Services;

public sealed class SetupCoreService : IDisposable
{
    public static SetupCoreService Shared { get; } = new();

    private readonly SetupCoreNative.EventCallback _eventDelegate;
    private bool _initialized;

    public event Action<ProgressEventDto>? ProgressReceived;
    public event Action<DesktopUpdateProgressEventDto>? DesktopUpdateProgressReceived;
    public event Action<TwoFactorEventDto>? TwoFactorRequired;
    public event Action<CertRevokeEventDto>? CertRevokeRequired;
    public event Action<AutoBackupPullResultDto>? AutoBackupUpdated;
    public event Action<string>? PairingClipboardCleared;

    private SetupCoreService()
    {
        _eventDelegate = OnNativeEvent;
    }

    public bool Initialize()
    {
        if (_initialized) return true;
        try
        {
            _initialized = SetupCoreNative.setup_core_init(_eventDelegate, IntPtr.Zero);
        }
        catch (DllNotFoundException)
        {
            _initialized = false;
        }
        return _initialized;
    }

    private void OnNativeEvent(IntPtr ctx, string eventName, string payloadJson)
    {
        try
        {
            switch (eventName)
            {
                case "progress":
                    var p = JsonSerializer.Deserialize<ProgressEventDto>(payloadJson);
                    if (p is not null) ProgressReceived?.Invoke(p);
                    break;
                case "desktop-update-progress":
                    var du = JsonSerializer.Deserialize<DesktopUpdateProgressEventDto>(payloadJson);
                    if (du is not null) DesktopUpdateProgressReceived?.Invoke(du);
                    break;
                case "twofa-required":
                    var t = JsonSerializer.Deserialize<TwoFactorEventDto>(payloadJson);
                    if (t is not null) TwoFactorRequired?.Invoke(t);
                    break;
                case "cert-revoke-required":
                    var c = JsonSerializer.Deserialize<CertRevokeEventDto>(payloadJson);
                    if (c is not null) CertRevokeRequired?.Invoke(c);
                    break;
                case "auto-backup-updated":
                    var b = JsonSerializer.Deserialize<AutoBackupPullResultDto>(payloadJson);
                    if (b is not null) AutoBackupUpdated?.Invoke(b);
                    break;
                case "pairing-clipboard-cleared":
                    PairingClipboardCleared?.Invoke(payloadJson);
                    break;
            }
        }
        catch
        {
            // Keep native callback boundary exception-free
        }
    }

    public Task<T> InvokeAsync<T>(string method, object? args = null)
    {
        return Task.Run(() =>
        {
            Initialize();
            var argsJson = args is null ? "{}" : JsonSerializer.Serialize(args);
            var raw = SetupCoreNative.TakeJsonString(SetupCoreNative.setup_core_invoke(method, argsJson));
            var env = JsonSerializer.Deserialize<CoreEnvelope<T>>(raw)
                ?? throw new InvalidOperationException($"无效的 setup-core 响应（{method}）");
            if (!env.Ok)
            {
                throw new InvalidOperationException(env.Error?.Message ?? $"操作失败（{method}）");
            }
            return env.Data!;
        });
    }

    public async Task InvokeVoidAsync(string method, object? args = null)
    {
        await Task.Run(() =>
        {
            Initialize();
            var argsJson = args is null ? "{}" : JsonSerializer.Serialize(args);
            var raw = SetupCoreNative.TakeJsonString(SetupCoreNative.setup_core_invoke(method, argsJson));
            var env = JsonSerializer.Deserialize<CoreEnvelope<JsonElement>>(raw)
                ?? throw new InvalidOperationException($"无效的 setup-core 响应（{method}）");
            if (!env.Ok)
            {
                throw new InvalidOperationException(env.Error?.Message ?? $"操作失败（{method}）");
            }
        });
    }

    public Task<AppInfoDto> GetAppInfoAsync() => Task.Run(() =>
    {
        Initialize();
        var raw = SetupCoreNative.TakeJsonString(SetupCoreNative.setup_core_app_info());
        var env = JsonSerializer.Deserialize<CoreEnvelope<AppInfoDto>>(raw);
        return env?.Ok == true && env.Data is not null ? env.Data : new AppInfoDto();
    });

    public Task<List<PhoneDto>> ListPhonesAsync() => InvokeAsync<List<PhoneDto>>("phones");
    public Task PairPhoneAsync(string udid) => InvokeVoidAsync("pair_phone", new { udid });
    public Task<AccountDto> GetAccountAsync() => InvokeAsync<AccountDto>("account");
    public Task<AccountDto> SignInAsync(string appleId, string password) =>
        InvokeAsync<AccountDto>("sign_in", new { apple_id = appleId, password });
    public Task Submit2FaAsync(ulong nonce, string action, string? code = null, uint? numberId = null) =>
        InvokeVoidAsync("submit_2fa", new { nonce, action, code, number_id = numberId });
    public Task SubmitCertRevokeAsync(ulong nonce, List<string>? serials) =>
        InvokeVoidAsync("submit_cert_revoke", new { nonce, serials });
    public Task SignOutAsync() => InvokeVoidAsync("sign_out");
    public Task<ReleaseDto> GetLatestReleaseAsync() => InvokeAsync<ReleaseDto>("latest_release");
    public Task<AppSettingsDto> GetSettingsAsync() => InvokeAsync<AppSettingsDto>("get_settings");
    public Task UpdateSettingsAsync(AppSettingsDto settings) =>
        InvokeVoidAsync("update_settings", new { settings });
    public Task<List<DeviceRecordDto>> GetRecordsAsync() => InvokeAsync<List<DeviceRecordDto>>("records");
    public Task ForgetPhoneAsync(string udid) => InvokeVoidAsync("forget_phone", new { udid });
    public Task<List<ExpiryReminderDto>> GetExpiryRemindersAsync() =>
        InvokeAsync<List<ExpiryReminderDto>>("expiry_reminders");

    public Task<DeviceRecordDto> InstallAsync(string? udid, string? localIpa = null, string? targetTag = null, bool preferWireless = false) =>
        InvokeAsync<DeviceRecordDto>("install", new
        {
            udid,
            local_ipa = localIpa,
            target_tag = targetTag,
            prefer_wireless = preferWireless
        });

    public Task<DeviceRecordDto> WirelessRenewAsync(string? udid, string? targetTag = null) =>
        InvokeAsync<DeviceRecordDto>("wireless_renew", new { udid, target_tag = targetTag });

    public Task InjectPairingFileAsync(string udid) =>
        InvokeVoidAsync("inject_pairing_file", new { udid });

    public Task CopyPairingSchemeUrlAsync(string udid) =>
        InvokeVoidAsync("copy_pairing_scheme_url", new { udid });

    public Task<List<AutoBackupPullResultDto>> PollAutoBackupAsync(string? udid = null) =>
        InvokeAsync<List<AutoBackupPullResultDto>>("poll_auto_backup", new { udid });

    public Task<List<LocalBackupDto>> ListLocalBackupsAsync(string? deviceName = null) =>
        InvokeAsync<List<LocalBackupDto>>("list_local_backups", new { device_name = deviceName });

    public Task<PushRestoreResultDto> PushBackupToDeviceAsync(string udid, string backupPath) =>
        InvokeAsync<PushRestoreResultDto>("push_backup_to_device", new { udid, backup_path = backupPath });

    public Task<WindowsDriverHealthDto> CheckDriverHealthAsync() =>
        InvokeAsync<WindowsDriverHealthDto>("check_windows_driver_health");

    public Task<DesktopSelfUpdateInfoDto> CheckDesktopSelfUpdateAsync(string? currentVersion = null, string? channel = null) =>
        InvokeAsync<DesktopSelfUpdateInfoDto>("check_desktop_self_update", new
        {
            current_version = currentVersion,
            channel
        });

    public Task<DesktopUpdateDownloadResultDto> DownloadAndVerifyDesktopUpdateAsync(
        string url,
        string expectedSha256,
        string? destPath = null,
        string? mirror = null) =>
        InvokeAsync<DesktopUpdateDownloadResultDto>("download_and_verify_desktop_update", new
        {
            url,
            expected_sha256 = expectedSha256,
            dest_path = destPath,
            mirror
        });

    public Task CancelDesktopSelfUpdateAsync() =>
        InvokeVoidAsync("cancel_desktop_self_update");

    public Task<int> CleanupDesktopUpdateCacheAsync() =>
        InvokeAsync<int>("cleanup_desktop_update_cache");

    public void Dispose()
    {
        if (_initialized)
        {
            SetupCoreNative.setup_core_shutdown();
            _initialized = false;
        }
    }
}
