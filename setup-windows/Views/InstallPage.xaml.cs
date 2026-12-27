using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using MistakeBook.Setup.Models;
using MistakeBook.Setup.Services;
using Windows.Storage.Pickers;
using WinRT.Interop;

namespace MistakeBook.Setup.Views;

public sealed partial class InstallPage : Page
{
    private List<PhoneDto> _phones = new();
    private string? _localIpaPath;

    public InstallPage()
    {
        InitializeComponent();
        SetupCoreService.Shared.ProgressReceived += OnProgressReceived;
        Loaded += async (_, _) => await InitializePageAsync();
        Unloaded += (_, _) => SetupCoreService.Shared.ProgressReceived -= OnProgressReceived;
    }

    private async Task InitializePageAsync()
    {
        await RefreshAccountAsync();
        await RefreshDevicesAsync();
    }

    private void OnProgressReceived(ProgressEventDto ev)
    {
        DispatcherQueue.TryEnqueue(() =>
        {
            InstallProgress.Visibility = Visibility.Visible;
            InstallProgress.Value = ev.Pct;
            ProgressLabel.Text = ev.Text;
        });
    }

    private void ShowBanner(InfoBarSeverity severity, string title, string message)
    {
        StatusBanner.Severity = severity;
        StatusBanner.Title = title;
        StatusBanner.Message = message;
        StatusBanner.IsOpen = true;
    }

    private async Task RefreshAccountAsync()
    {
        try
        {
            var account = await SetupCoreService.Shared.GetAccountAsync();
            SignedOutPanel.Visibility = account.SignedIn ? Visibility.Collapsed : Visibility.Visible;
            SignedInPanel.Visibility = account.SignedIn ? Visibility.Visible : Visibility.Collapsed;
            SignedInText.Text = account.SignedIn ? $"已登录：{account.AppleId}" : string.Empty;
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Warning, "无法读取账户状态", ex.Message);
        }
    }

    private async Task RefreshDevicesAsync()
    {
        try
        {
            _phones = await SetupCoreService.Shared.ListPhonesAsync();
            DeviceCombo.Items.Clear();
            foreach (var p in _phones)
            {
                var status = p.Locked ? "锁屏" : p.Paired ? "已配对" : "未信任";
                DeviceCombo.Items.Add($"{p.Name} · iOS {p.Ios} · {p.Connection} ({status})");
            }

            if (_phones.Count > 0)
            {
                DeviceCombo.SelectedIndex = 0;
                DeviceHintText.Text = "检测到已连接设备；若未信任此电脑，请先解锁屏幕并点击「配对并信任」。";
            }
            else
            {
                DeviceHintText.Text = "暂未检测到 iPhone。请通过 USB 连接，或确认已配对的 iPhone 与电脑位于同一 Wi-Fi。";
            }
        }
        catch (Exception ex)
        {
            DeviceHintText.Text = ex.Message;
            ShowBanner(InfoBarSeverity.Error, "设备检测失败", ex.Message);
        }
    }

    private PhoneDto? SelectedPhone =>
        DeviceCombo.SelectedIndex >= 0 && DeviceCombo.SelectedIndex < _phones.Count
            ? _phones[DeviceCombo.SelectedIndex]
            : null;

    private async void RefreshDevicesBtn_Click(object sender, RoutedEventArgs e) => await RefreshDevicesAsync();

    private async void PairDeviceBtn_Click(object sender, RoutedEventArgs e)
    {
        var phone = SelectedPhone;
        if (phone is null)
        {
            ShowBanner(InfoBarSeverity.Warning, "请先选择设备", "请连接并选择一台 iPhone。");
            return;
        }

        PairDeviceBtn.IsEnabled = false;
        try
        {
            await SetupCoreService.Shared.PairPhoneAsync(phone.Udid);
            ShowBanner(InfoBarSeverity.Success, "配对成功", $"已与「{phone.Name}」建立信任关系。");
            await RefreshDevicesAsync();
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Error, "配对失败", ex.Message);
        }
        finally
        {
            PairDeviceBtn.IsEnabled = true;
        }
    }

    private async void SignInBtn_Click(object sender, RoutedEventArgs e)
    {
        SignInBtn.IsEnabled = false;
        SignInRing.IsActive = true;
        try
        {
            var account = await SetupCoreService.Shared.SignInAsync(AppleIdBox.Text.Trim(), PasswordBox.Password);
            PasswordBox.Password = string.Empty;
            ShowBanner(InfoBarSeverity.Success, "登录成功", $"欢迎使用，{account.AppleId}");
            await RefreshAccountAsync();
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Error, "登录失败", ex.Message);
        }
        finally
        {
            SignInBtn.IsEnabled = true;
            SignInRing.IsActive = false;
        }
    }

    private async void SignOutBtn_Click(object sender, RoutedEventArgs e)
    {
        try
        {
            await SetupCoreService.Shared.SignOutAsync();
            await RefreshAccountAsync();
            ShowBanner(InfoBarSeverity.Informational, "已退出登录", "本地钥匙串中的临时认证状态已清理。");
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Error, "退出失败", ex.Message);
        }
    }

    private async void PickIpaBtn_Click(object sender, RoutedEventArgs e)
    {
        var picker = new FileOpenPicker();
        picker.FileTypeFilter.Add(".ipa");
        if (App.MainWindowInstance is not null)
        {
            var hwnd = WindowNative.GetWindowHandle(App.MainWindowInstance);
            InitializeWithWindow.Initialize(picker, hwnd);
        }
        var file = await picker.PickSingleFileAsync();
        if (file is not null)
        {
            _localIpaPath = file.Path;
            SelectedIpaText.Text = $"已选本地包：{file.Name}";
        }
    }

    private async void InstallBtn_Click(object sender, RoutedEventArgs e) =>
        await RunInstallAsync(preferWireless: false);

    private async void WirelessRenewBtn_Click(object sender, RoutedEventArgs e) =>
        await RunInstallAsync(preferWireless: true);

    private async Task RunInstallAsync(bool preferWireless)
    {
        InstallBtn.IsEnabled = false;
        WirelessRenewBtn.IsEnabled = false;
        InstallRing.IsActive = true;
        InstallProgress.Visibility = Visibility.Visible;
        InstallProgress.Value = 5;
        ProgressLabel.Text = preferWireless ? "正在通过 Wi-Fi 连接设备…" : "正在准备安装包…";

        try
        {
            var phone = SelectedPhone;
            var rec = preferWireless
                ? await SetupCoreService.Shared.WirelessRenewAsync(phone?.Udid)
                : await SetupCoreService.Shared.InstallAsync(phone?.Udid, _localIpaPath, preferWireless: false);

            var modeLabel = preferWireless ? "无线续签成功" : "安装成功";
            ShowBanner(InfoBarSeverity.Success, modeLabel,
                $"已将 {rec.ReleaseTag} 安装至「{rec.PhoneName}」，{(rec.PairingInjected ? "并已自动注入本机续签凭证。" : "可前往「我的设备」手动注入续签凭证。")}");
            await RefreshDevicesAsync();
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Error, preferWireless ? "无线续签失败" : "安装失败", ex.Message);
        }
        finally
        {
            InstallBtn.IsEnabled = true;
            WirelessRenewBtn.IsEnabled = true;
            InstallRing.IsActive = false;
        }
    }
}
