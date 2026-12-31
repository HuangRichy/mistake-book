using Microsoft.UI;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using MistakeBook.Setup.Backdrop;
using MistakeBook.Setup.Models;
using MistakeBook.Setup.Services;
using MistakeBook.Setup.Views;
using WinRT.Interop;

namespace MistakeBook.Setup;

public sealed partial class MainWindow : Window
{
    private readonly TrayIconService _trayIcon = new();
    private readonly DispatcherTimer _backgroundPollTimer = new();
    private WindowBackdropMode _currentBackdropMode;

    public MainWindow()
    {
        InitializeComponent();

        ExtendsContentIntoTitleBar = true;
        SetTitleBar(AppTitleBar);

        ConfigureWindowChrome();
        ApplySavedBackdropAsync();

        SetupCoreService.Shared.TwoFactorRequired += OnTwoFactorRequired;
        SetupCoreService.Shared.CertRevokeRequired += OnCertRevokeRequired;

        Closed += OnWindowClosed;

        _backgroundPollTimer.Interval = TimeSpan.FromMinutes(15);
        _backgroundPollTimer.Tick += async (_, _) => await RunBackgroundMaintenanceAsync();
        _backgroundPollTimer.Start();

        NavView.SelectedItem = NavView.MenuItems[0];
        _ = RunStartupDesktopUpdateTasksAsync();
        _ = RunBackgroundMaintenanceAsync();
    }

    private void ConfigureWindowChrome()
    {
        var hwnd = WindowNative.GetWindowHandle(this);
        var windowId = Win32Interop.GetWindowIdFromWindow(hwnd);
        var appWindow = AppWindow.GetFromWindowId(windowId);
        appWindow.Resize(new Windows.Graphics.SizeInt32(1020, 720));

        var iconPath = Path.Combine(AppContext.BaseDirectory, "Assets", "app.ico");
        if (File.Exists(iconPath))
        {
            appWindow.SetIcon(iconPath);
        }

        _trayIcon.Initialize(hwnd, iconPath, "错题本安装助手 · MistakeBook Setup");
    }

    private async void ApplySavedBackdropAsync()
    {
        try
        {
            var settings = await SetupCoreService.Shared.GetSettingsAsync();
            var info = await SetupCoreService.Shared.GetAppInfoAsync();
            VersionBadgeText.Text = $"v{info.Version}";
            _currentBackdropMode = BackdropManager.ParseMode(settings.BackdropMode);
        }
        catch
        {
            _currentBackdropMode = BackdropManager.DefaultMode;
        }
        ApplyBackdrop(_currentBackdropMode);
    }

    public void ApplyBackdrop(WindowBackdropMode mode)
    {
        _currentBackdropMode = mode;
        BackdropManager.Apply(this, mode);

        if (mode == WindowBackdropMode.Solid)
        {
            RootGrid.Background = (Microsoft.UI.Xaml.Media.Brush)
                Application.Current.Resources["ApplicationPageBackgroundThemeBrush"];
        }
        else
        {
            RootGrid.Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(Colors.Transparent);
        }
    }

    public WindowBackdropMode CurrentBackdropMode => _currentBackdropMode;

    private void NavView_SelectionChanged(NavigationView sender, NavigationViewSelectionChangedEventArgs args)
    {
        if (args.SelectedItemContainer is not NavigationViewItem item) return;
        var tag = item.Tag?.ToString();
        var targetPage = tag switch
        {
            "install" => typeof(InstallPage),
            "devices" => typeof(DevicesPage),
            "backups" => typeof(BackupsPage),
            "settings" => typeof(SettingsPage),
            _ => typeof(InstallPage)
        };
        if (ContentFrame.CurrentSourcePageType != targetPage)
        {
            ContentFrame.Navigate(targetPage);
        }
    }

    private void OpenSettingsForUpdate_Click(object sender, RoutedEventArgs e)
    {
        if (NavView.MenuItems.Count > 3)
        {
            NavView.SelectedItem = NavView.MenuItems[3];
        }
        if (ContentFrame.CurrentSourcePageType != typeof(SettingsPage))
        {
            ContentFrame.Navigate(typeof(SettingsPage));
        }
    }

    private async Task RunStartupDesktopUpdateTasksAsync()
    {
        try
        {
            await SetupCoreService.Shared.CleanupDesktopUpdateCacheAsync();
        }
        catch
        {
            // Ignore cache cleanup failure at startup
        }

        try
        {
            var settings = await SetupCoreService.Shared.GetSettingsAsync();
            if (!settings.AutoCheckUpdates) return;

            var update = await SetupCoreService.Shared.CheckDesktopSelfUpdateAsync();
            if (!update.HasUpdate) return;

            DispatcherQueue.TryEnqueue(() =>
            {
                DesktopUpdateInfoBar.Title = $"发现桌面端新版本 {update.Tag}";
                DesktopUpdateInfoBar.Message = update.Sha256Official
                    ? $"当前版本 v{update.CurrentVersion}，可前往「设置与驱动体检」一键下载并校验更新。"
                    : $"当前版本 v{update.CurrentVersion}，暂未获取到官方 SHA-256，请前往发布页手动查看。";
                DesktopUpdateInfoBar.Severity = update.Sha256Official
                    ? InfoBarSeverity.Informational
                    : InfoBarSeverity.Warning;
                DesktopUpdateInfoBar.IsOpen = true;
            });
        }
        catch
        {
            // Silent startup update check
        }
    }

    private async Task RunBackgroundMaintenanceAsync()
    {
        try
        {
            var settings = await SetupCoreService.Shared.GetSettingsAsync();
            if (settings.ExpiryRemindersEnabled)
            {
                var reminders = await SetupCoreService.Shared.GetExpiryRemindersAsync();
                ExpiryNotificationService.NotifyDueDevices(reminders);
            }
            if (settings.AutoBackupEnabled)
            {
                _ = await SetupCoreService.Shared.PollAutoBackupAsync();
            }
        }
        catch
        {
            // Silent background maintenance
        }
    }

    private void OnTwoFactorRequired(TwoFactorEventDto ev)
    {
        DispatcherQueue.TryEnqueue(async () =>
        {
            var codeBox = new TextBox
            {
                PlaceholderText = "请输入 6 位双重认证验证码",
                MaxLength = 6
            };
            var panel = new StackPanel { Spacing = 10 };
            panel.Children.Add(new TextBlock { Text = ev.Hint, TextWrapping = TextWrapping.Wrap });
            if (!string.IsNullOrWhiteSpace(ev.LastError))
            {
                panel.Children.Add(new InfoBar
                {
                    IsOpen = true,
                    IsClosable = false,
                    Severity = InfoBarSeverity.Error,
                    Message = ev.LastError
                });
            }
            panel.Children.Add(codeBox);

            var dialog = new ContentDialog
            {
                Title = "Apple ID 双重认证",
                Content = panel,
                PrimaryButtonText = "验证",
                SecondaryButtonText = "重新发送",
                CloseButtonText = "取消",
                DefaultButton = ContentDialogButton.Primary,
                XamlRoot = Content.XamlRoot
            };

            var result = await dialog.ShowAsync();
            if (result == ContentDialogResult.Primary)
            {
                await SetupCoreService.Shared.Submit2FaAsync(ev.Nonce, "submit", codeBox.Text.Trim());
            }
            else if (result == ContentDialogResult.Secondary)
            {
                await SetupCoreService.Shared.Submit2FaAsync(ev.Nonce, "resend");
            }
            else
            {
                await SetupCoreService.Shared.Submit2FaAsync(ev.Nonce, "cancel");
            }
        });
    }

    private void OnCertRevokeRequired(CertRevokeEventDto ev)
    {
        DispatcherQueue.TryEnqueue(async () =>
        {
            var checkBoxes = new List<(CheckBox Box, string Serial)>();
            var panel = new StackPanel { Spacing = 8 };
            panel.Children.Add(new TextBlock
            {
                Text = "该 Apple ID 开发证书已达上限（最多 2 个）。请勾选要撤销的旧证书（未勾选则取消本次安装）：",
                TextWrapping = TextWrapping.Wrap
            });

            foreach (var cert in ev.Certs)
            {
                var cb = new CheckBox
                {
                    Content = $"{cert.Name} · {cert.MachineName} ({cert.ExpirationDate})"
                };
                checkBoxes.Add((cb, cert.SerialNumber));
                panel.Children.Add(cb);
            }

            var dialog = new ContentDialog
            {
                Title = "确认撤销旧开发证书",
                Content = panel,
                PrimaryButtonText = "撤销所选并继续",
                CloseButtonText = "取消安装",
                DefaultButton = ContentDialogButton.Close,
                XamlRoot = Content.XamlRoot
            };

            var result = await dialog.ShowAsync();
            if (result == ContentDialogResult.Primary)
            {
                var selected = checkBoxes.Where(x => x.Box.IsChecked == true).Select(x => x.Serial).ToList();
                await SetupCoreService.Shared.SubmitCertRevokeAsync(ev.Nonce, selected.Count > 0 ? selected : null);
            }
            else
            {
                await SetupCoreService.Shared.SubmitCertRevokeAsync(ev.Nonce, null);
            }
        });
    }

    private void OnWindowClosed(object sender, WindowEventArgs args)
    {
        _backgroundPollTimer.Stop();
        SetupCoreService.Shared.TwoFactorRequired -= OnTwoFactorRequired;
        SetupCoreService.Shared.CertRevokeRequired -= OnCertRevokeRequired;
        _trayIcon.Dispose();
        SetupCoreService.Shared.Dispose();
    }
}
