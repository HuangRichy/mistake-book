using System.Diagnostics;
using System.IO;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using MistakeBook.Setup.Backdrop;
using MistakeBook.Setup.Models;
using MistakeBook.Setup.Services;

namespace MistakeBook.Setup.Views;

public sealed partial class SettingsPage : Page
{
    private bool _loading;
    private bool _desktopUpdateDownloading;
    private AppSettingsDto _settings = new();
    private DesktopSelfUpdateInfoDto? _desktopUpdate;
    private IReadOnlyList<BackdropOption> _backdropOptions = Array.Empty<BackdropOption>();

    public SettingsPage()
    {
        InitializeComponent();
        Loaded += async (_, _) =>
        {
            SetupCoreService.Shared.DesktopUpdateProgressReceived -= OnDesktopUpdateProgress;
            SetupCoreService.Shared.DesktopUpdateProgressReceived += OnDesktopUpdateProgress;
            await LoadAsync();
        };
        Unloaded += (_, _) =>
        {
            SetupCoreService.Shared.DesktopUpdateProgressReceived -= OnDesktopUpdateProgress;
        };
    }

    private void ShowBanner(InfoBarSeverity severity, string title, string message)
    {
        StatusBanner.Severity = severity;
        StatusBanner.Title = title;
        StatusBanner.Message = message;
        StatusBanner.IsOpen = true;
    }

    private async Task LoadAsync()
    {
        _loading = true;
        try
        {
            var info = await SetupCoreService.Shared.GetAppInfoAsync();
            DesktopCurrentVersionText.Text = $"当前版本：v{info.Version}";

            _backdropOptions = BackdropManager.AvailableOptions;
            BackdropCombo.Items.Clear();
            foreach (var opt in _backdropOptions)
            {
                BackdropCombo.Items.Add($"{opt.DisplayName} — {opt.Description}");
            }

            BackdropOsNote.Text = BackdropManager.IsWindows11
                ? $"当前系统：Windows 11（Build {BackdropManager.OsBuildNumber}），支持全部 5 种系统材质（默认 Mica Base）。"
                : $"当前系统：Windows 10（Build {BackdropManager.OsBuildNumber}），已自动隐藏 Mica 选项，支持 Acrylic Base、Thin Acrylic 与 Solid（默认 Acrylic Base）。";

            _settings = await SetupCoreService.Shared.GetSettingsAsync();
            MirrorBox.Text = _settings.GithubMirror;
            AnisetteBox.Text = _settings.AnisetteUrl;
            ChannelCombo.SelectedIndex = _settings.UpdateChannel.Equals("snapshot", StringComparison.OrdinalIgnoreCase) ? 1 : 0;
            AutoUpdateToggle.IsOn = _settings.AutoCheckUpdates;
            AutoBackupToggle.IsOn = _settings.AutoBackupEnabled;
            ExpiryReminderToggle.IsOn = _settings.ExpiryRemindersEnabled;

            var activeMode = BackdropManager.ParseMode(_settings.BackdropMode);
            var idx = _backdropOptions.ToList().FindIndex(o => o.Mode == activeMode);
            BackdropCombo.SelectedIndex = idx >= 0 ? idx : 0;
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Error, "读取设置失败", ex.Message);
        }
        finally
        {
            _loading = false;
        }

        await RunDriverHealthCheckAsync();
    }

    private async Task RunDriverHealthCheckAsync()
    {
        HealthRing.IsActive = true;
        try
        {
            var report = await SetupCoreService.Shared.CheckDriverHealthAsync();
            HealthSummaryText.Text = report.OverallOk ? "体检通过" : "检测到需要处理的问题";
            HealthDetailsText.Text =
                $"Apple Mobile Device Service：{report.ServiceStatus}\n" +
                $"Apple Devices（商店版）：{(report.AppleDevicesInstalled ? "已安装" : "未安装")}\n" +
                $"iTunes（经典版）：{(report.ItunesInstalled ? "已安装" : "未安装")}\n" +
                $"usbmuxd 通信通道：{(report.UsbmuxdPipeExists ? "正常" : "不可用")}\n" +
                $"Windows 防火墙：{report.FirewallStatus}";

            if (report.Issues.Count > 0)
            {
                HealthAdviceBar.Severity = InfoBarSeverity.Warning;
                HealthAdviceBar.Title = string.Join("；", report.Issues);
                HealthAdviceBar.Message = string.Join(" ", report.Recommendations);
                HealthAdviceBar.IsOpen = true;
            }
            else if (report.Recommendations.Count > 0)
            {
                HealthAdviceBar.Severity = InfoBarSeverity.Informational;
                HealthAdviceBar.Title = "驱动状态良好";
                HealthAdviceBar.Message = string.Join(" ", report.Recommendations);
                HealthAdviceBar.IsOpen = true;
            }
            else
            {
                HealthAdviceBar.IsOpen = false;
            }
        }
        catch (Exception ex)
        {
            HealthSummaryText.Text = "体检失败";
            HealthDetailsText.Text = ex.Message;
        }
        finally
        {
            HealthRing.IsActive = false;
        }
    }

    private async void BackdropCombo_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (_loading) return;
        var idx = BackdropCombo.SelectedIndex;
        if (idx < 0 || idx >= _backdropOptions.Count) return;

        var selected = _backdropOptions[idx];
        App.MainWindowInstance?.ApplyBackdrop(selected.Mode);
        _settings.BackdropMode = selected.Key;
        try
        {
            await SetupCoreService.Shared.UpdateSettingsAsync(_settings);
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Warning, "保存材质设置失败", ex.Message);
        }
    }

    private async void SaveSettingsBtn_Click(object sender, RoutedEventArgs e)
    {
        SaveSettingsBtn.IsEnabled = false;
        try
        {
            _settings.GithubMirror = MirrorBox.Text.Trim();
            _settings.AnisetteUrl = AnisetteBox.Text.Trim();
            _settings.UpdateChannel = ChannelCombo.SelectedIndex == 1 ? "snapshot" : "stable";
            _settings.AutoCheckUpdates = AutoUpdateToggle.IsOn;
            _settings.AutoBackupEnabled = AutoBackupToggle.IsOn;
            _settings.ExpiryRemindersEnabled = ExpiryReminderToggle.IsOn;
            await SetupCoreService.Shared.UpdateSettingsAsync(_settings);
            ShowBanner(InfoBarSeverity.Success, "设置已保存", "配置已安全写入本机并刷新版本缓存。");
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Error, "保存设置失败", ex.Message);
        }
        finally
        {
            SaveSettingsBtn.IsEnabled = true;
        }
    }

    private async void RunHealthBtn_Click(object sender, RoutedEventArgs e) =>
        await RunDriverHealthCheckAsync();

    private void OnDesktopUpdateProgress(DesktopUpdateProgressEventDto ev)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            DesktopUpdateProgressPanel.Visibility = Visibility.Visible;
            DesktopUpdateProgressBar.Value = Math.Clamp(ev.Percent, 0u, 100u);
            var stageLabel = ev.Stage switch
            {
                "verifying" => "校验中",
                "done" => "校验完成",
                "cancelled" => "已取消",
                "error" => "失败",
                _ => "下载中"
            };
            DesktopUpdateProgressText.Text = string.IsNullOrWhiteSpace(ev.Message)
                ? $"{stageLabel} · {ev.Percent}%"
                : $"{ev.Percent}% · {ev.Message}";
        });
    }

    private async void CheckDesktopUpdateBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_desktopUpdateDownloading) return;
        CheckDesktopUpdateBtn.IsEnabled = false;
        DesktopCheckRing.IsActive = true;
        DesktopUpdateStatusText.Text = "正在查询官方 GitHub Releases…";
        try
        {
            var channel = ChannelCombo.SelectedIndex == 1 ? "snapshot" : "stable";
            var info = await SetupCoreService.Shared.CheckDesktopSelfUpdateAsync(null, channel);
            _desktopUpdate = info;
            DesktopCurrentVersionText.Text = $"当前版本：v{info.CurrentVersion}";

            if (!info.HasUpdate)
            {
                DesktopUpdateDetailsPanel.Visibility = Visibility.Collapsed;
                DesktopUpdateStatusText.Text = string.IsNullOrEmpty(info.Tag)
                    ? $"当前通道（{info.Channel}）暂未发布可用的桌面端安装包。"
                    : $"已是最新版本（v{info.CurrentVersion}，通道：{info.Channel}）。";
                return;
            }

            DesktopUpdateStatusText.Text = $"发现新版本 {info.Tag}（通道：{info.Channel}）";
            DesktopUpdateVersionText.Text = info.SizeBytes > 0
                ? $"{info.AssetName}（约 {info.SizeBytes / (1024.0 * 1024.0):F1} MB）"
                : info.AssetName;
            DesktopUpdateNotesText.Text = string.IsNullOrWhiteSpace(info.ReleaseNotes)
                ? "该版本暂无更新说明。"
                : info.ReleaseNotes;
            DesktopUpdateSha256Text.Text = info.Sha256Official && !string.IsNullOrWhiteSpace(info.Sha256)
                ? $"官方 SHA-256：{info.Sha256}"
                : "警告：暂未从官方 GitHub 获取到 SHA-256 校验值，已禁用一键下载安装。";
            DownloadInstallUpdateBtn.IsEnabled = info.Sha256Official && !string.IsNullOrWhiteSpace(info.Sha256);
            DesktopUpdateProgressPanel.Visibility = Visibility.Collapsed;
            DesktopUpdateDetailsPanel.Visibility = Visibility.Visible;
        }
        catch (Exception ex)
        {
            DesktopUpdateStatusText.Text = $"检查更新失败：{ex.Message}";
            DesktopUpdateDetailsPanel.Visibility = Visibility.Collapsed;
        }
        finally
        {
            DesktopCheckRing.IsActive = false;
            CheckDesktopUpdateBtn.IsEnabled = true;
        }
    }

    private async void DownloadInstallUpdateBtn_Click(object sender, RoutedEventArgs e)
    {
        if (_desktopUpdateDownloading || _desktopUpdate is null) return;
        if (!_desktopUpdate.Sha256Official || string.IsNullOrWhiteSpace(_desktopUpdate.Sha256))
        {
            ShowBanner(InfoBarSeverity.Warning, "无法下载更新", "缺少官方 SHA-256 校验值，已拒绝下载。");
            return;
        }

        _desktopUpdateDownloading = true;
        CheckDesktopUpdateBtn.IsEnabled = false;
        DownloadInstallUpdateBtn.IsEnabled = false;
        CancelDesktopUpdateBtn.Visibility = Visibility.Visible;
        DesktopUpdateProgressPanel.Visibility = Visibility.Visible;
        DesktopUpdateProgressBar.Value = 0;
        DesktopUpdateProgressText.Text = "0% · 正在准备下载…";

        try
        {
            var result = await SetupCoreService.Shared.DownloadAndVerifyDesktopUpdateAsync(
                _desktopUpdate.DownloadUrl,
                _desktopUpdate.Sha256,
                _desktopUpdate.AssetName,
                string.IsNullOrWhiteSpace(_settings.GithubMirror) ? null : _settings.GithubMirror
            );

            var verifiedCanonicalPath = VerifyAndHardenInstallerPath(result.FilePath, _desktopUpdate.Sha256, out var lockedStream);
            using (lockedStream)
            {
                DesktopUpdateProgressBar.Value = 100;
                DesktopUpdateProgressText.Text = "100% · 校验通过，正在启动安装向导…";

                Process.Start(new ProcessStartInfo(verifiedCanonicalPath)
                {
                    UseShellExecute = true,
                    WorkingDirectory = Path.GetDirectoryName(verifiedCanonicalPath)
                });
            }
            Application.Current.Exit();
        }
        catch (Exception ex)
        {
            DesktopUpdateProgressText.Text = ex.Message;
            ShowBanner(InfoBarSeverity.Warning, "更新未完成", ex.Message);
        }
        finally
        {
            _desktopUpdateDownloading = false;
            CancelDesktopUpdateBtn.Visibility = Visibility.Collapsed;
            CheckDesktopUpdateBtn.IsEnabled = true;
            DownloadInstallUpdateBtn.IsEnabled = _desktopUpdate?.Sha256Official == true &&
                                                 !string.IsNullOrWhiteSpace(_desktopUpdate.Sha256);
        }
    }

    private static string VerifyAndHardenInstallerPath(
        string candidatePath,
        string expectedSha256Hex,
        out FileStream lockedReadStream)
    {
        if (string.IsNullOrWhiteSpace(candidatePath))
        {
            throw new InvalidOperationException("更新安装包路径为空。");
        }

        var canonicalPath = Path.GetFullPath(candidatePath);
        if (!string.Equals(Path.GetExtension(canonicalPath), ".exe", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("更新安装包扩展名非法（仅允许 .exe）。");
        }

        var allowedRoots = new[]
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "MistakeBook", "Setup", "data", "cache", "desktop-updates"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MistakeBook", "Setup", "data", "cache", "desktop-updates"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "MistakeBook", "Setup", "cache", "desktop-updates"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MistakeBook", "Setup", "cache", "desktop-updates"),
        }
        .Where(r => !string.IsNullOrWhiteSpace(r))
        .Select(r => Path.GetFullPath(r).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
        .Distinct(StringComparer.OrdinalIgnoreCase)
        .ToArray();

        var parentDir = Path.GetDirectoryName(canonicalPath);
        if (string.IsNullOrWhiteSpace(parentDir))
        {
            throw new InvalidOperationException("无法解析更新安装包目录。");
        }

        var inAllowedCache = allowedRoots.Any(root =>
            canonicalPath.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase));
        if (!inAllowedCache)
        {
            throw new InvalidOperationException("更新安装包位于非受信任目录，已拒绝执行。");
        }

        var dirInfo = new DirectoryInfo(parentDir);
        if (!dirInfo.Exists)
        {
            throw new InvalidOperationException("更新缓存目录不存在。");
        }
        if ((dirInfo.Attributes & FileAttributes.ReparsePoint) != 0)
        {
            throw new InvalidOperationException("更新缓存目录不能是符号链接或重解析点。");
        }

        var fileInfo = new FileInfo(canonicalPath);
        if (!fileInfo.Exists)
        {
            throw new InvalidOperationException("未找到已下载的更新安装包。");
        }
        if ((fileInfo.Attributes & FileAttributes.ReparsePoint) != 0)
        {
            throw new InvalidOperationException("更新安装包不能是符号链接或重解析点。");
        }

        HardenWindowsDirectoryAcl(dirInfo);
        HardenWindowsFileAcl(fileInfo);

        var expectedBytes = Convert.FromHexString(expectedSha256Hex.Trim());
        if (expectedBytes.Length != 32)
        {
            throw new InvalidOperationException("官方 SHA-256 校验值格式无效。");
        }

        // Open with FileShare.Read to prevent concurrent writers during hash check and Process.Start (TOCTOU mitigation).
        var stream = new FileStream(canonicalPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        try
        {
            using var hasher = SHA256.Create();
            var actualBytes = hasher.ComputeHash(stream);
            if (!CryptographicOperations.FixedTimeEquals(actualBytes, expectedBytes))
            {
                throw new InvalidOperationException("更新安装包 SHA-256 二次校验失败，已阻止启动。");
            }
            stream.Position = 0;
            lockedReadStream = stream;
            return canonicalPath;
        }
        catch
        {
            stream.Dispose();
            throw;
        }
    }

    private static void HardenWindowsDirectoryAcl(DirectoryInfo directory)
    {
        var currentUser = WindowsIdentity.GetCurrent().User
            ?? throw new InvalidOperationException("无法获取当前 Windows 用户身份。");
        var systemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        var adminsSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);

        var security = new DirectorySecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        const InheritanceFlags inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        security.AddAccessRule(new FileSystemAccessRule(currentUser, FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
        security.AddAccessRule(new FileSystemAccessRule(systemSid, FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
        security.AddAccessRule(new FileSystemAccessRule(adminsSid, FileSystemRights.FullControl, inherit, PropagationFlags.None, AccessControlType.Allow));
        directory.SetAccessControl(security);
    }

    private static void HardenWindowsFileAcl(FileInfo file)
    {
        var currentUser = WindowsIdentity.GetCurrent().User
            ?? throw new InvalidOperationException("无法获取当前 Windows 用户身份。");
        var systemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        var adminsSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);

        var security = new FileSecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new FileSystemAccessRule(currentUser, FileSystemRights.FullControl, AccessControlType.Allow));
        security.AddAccessRule(new FileSystemAccessRule(systemSid, FileSystemRights.FullControl, AccessControlType.Allow));
        security.AddAccessRule(new FileSystemAccessRule(adminsSid, FileSystemRights.FullControl, AccessControlType.Allow));
        file.SetAccessControl(security);
    }

    private async void CancelDesktopUpdateBtn_Click(object sender, RoutedEventArgs e)
    {
        CancelDesktopUpdateBtn.IsEnabled = false;
        try
        {
            await SetupCoreService.Shared.CancelDesktopSelfUpdateAsync();
        }
        catch
        {
            // Ignore cancel errors
        }
        finally
        {
            CancelDesktopUpdateBtn.IsEnabled = true;
        }
    }
}
