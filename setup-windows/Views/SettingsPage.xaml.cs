using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using MistakeBook.Setup.Backdrop;
using MistakeBook.Setup.Models;
using MistakeBook.Setup.Services;

namespace MistakeBook.Setup.Views;

public sealed partial class SettingsPage : Page
{
    private bool _loading;
    private AppSettingsDto _settings = new();
    private IReadOnlyList<BackdropOption> _backdropOptions = Array.Empty<BackdropOption>();

    public SettingsPage()
    {
        InitializeComponent();
        Loaded += async (_, _) => await LoadAsync();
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
}
