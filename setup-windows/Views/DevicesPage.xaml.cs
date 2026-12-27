using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using MistakeBook.Setup.Models;
using MistakeBook.Setup.Services;

namespace MistakeBook.Setup.Views;

public sealed partial class DevicesPage : Page
{
    public DevicesPage()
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
        BusyRing.IsActive = true;
        DevicesListPanel.Children.Clear();
        try
        {
            var records = await SetupCoreService.Shared.GetRecordsAsync();
            var reminders = await SetupCoreService.Shared.GetExpiryRemindersAsync();
            var reminderMap = reminders.ToDictionary(r => r.Udid, StringComparer.OrdinalIgnoreCase);

            List<PhoneDto> livePhones = new();
            try
            {
                livePhones = await SetupCoreService.Shared.ListPhonesAsync();
            }
            catch
            {
                // Still show persisted records even when usbmuxd is temporarily stopped
            }

            if (records.Count == 0 && livePhones.Count == 0)
            {
                DevicesListPanel.Children.Add(new InfoBar
                {
                    IsOpen = true,
                    IsClosable = false,
                    Severity = InfoBarSeverity.Informational,
                    Title = "暂无已登记设备",
                    Message = "请连接 iPhone 并在「一键安装」页面完成首次自签名安装。"
                });
                return;
            }

            foreach (var rec in records)
            {
                var live = livePhones.FirstOrDefault(p => p.Udid.Equals(rec.Udid, StringComparison.OrdinalIgnoreCase));
                reminderMap.TryGetValue(rec.Udid, out var rem);

                var statusText = rem switch
                {
                    { Expired: true } => "已过期，需要重新签名",
                    { DueSoon: true } => $"即将过期（约剩 {rem.HoursRemaining} 小时）",
                    { PaidTeam: true } => "付费开发者证书（长期有效）",
                    not null => $"剩余约 {rem.HoursRemaining} 小时（{Math.Max(1, rem.HoursRemaining / 24)} 天）",
                    _ => "未知有效期"
                };

                var cardContent = new StackPanel { Spacing = 8 };
                cardContent.Children.Add(new TextBlock
                {
                    Text = $"版本：{rec.ReleaseTag} · 连接方式：{live?.Connection ?? rec.LastConnection ?? "离线"} · {(rec.PairingInjected ? "已注入续签凭证" : "未注入凭证")}",
                    Foreground = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["TextFillColorSecondaryBrush"]
                });
                cardContent.Children.Add(new TextBlock
                {
                    Text = $"签名状态：{statusText}"
                });
                if (rec.LastBackupAt.HasValue)
                {
                    var dt = DateTimeOffset.FromUnixTimeSeconds(rec.LastBackupAt.Value).ToLocalTime();
                    cardContent.Children.Add(new TextBlock
                    {
                        Text = $"最近自动备份：{dt:yyyy-MM-dd HH:mm}",
                        Foreground = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["TextFillColorSecondaryBrush"]
                    });
                }

                var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
                var renewBtn = new Button { Content = "无线续签", Style = (Style)Application.Current.Resources["AccentButtonStyle"] };
                renewBtn.Click += async (_, _) => await RunActionAsync(async () =>
                {
                    await SetupCoreService.Shared.WirelessRenewAsync(rec.Udid);
                    ShowBanner(InfoBarSeverity.Success, "无线续签完成", $"「{rec.PhoneName}」已成功续签。");
                });
                var injectBtn = new Button { Content = "注入配对凭证" };
                injectBtn.Click += async (_, _) => await RunActionAsync(async () =>
                {
                    await SetupCoreService.Shared.InjectPairingFileAsync(rec.Udid);
                    ShowBanner(InfoBarSeverity.Success, "凭证已注入", $"已将 Pairing File 写入「{rec.PhoneName}」沙盒。");
                });
                var copyBtn = new Button { Content = "复制导入链接" };
                copyBtn.Click += async (_, _) => await RunActionAsync(async () =>
                {
                    await SetupCoreService.Shared.CopyPairingSchemeUrlAsync(rec.Udid);
                    ShowBanner(InfoBarSeverity.Informational, "已复制导入链接", "mistakebook://pairing 链接将在 60 秒后自动清空。");
                });
                var forgetBtn = new Button { Content = "移除记录" };
                forgetBtn.Click += async (_, _) => await RunActionAsync(async () =>
                {
                    await SetupCoreService.Shared.ForgetPhoneAsync(rec.Udid);
                });

                actions.Children.Add(renewBtn);
                actions.Children.Add(injectBtn);
                actions.Children.Add(copyBtn);
                actions.Children.Add(forgetBtn);
                cardContent.Children.Add(actions);

                DevicesListPanel.Children.Add(new Expander
                {
                    Header = $"{rec.PhoneName} · iOS {rec.Ios}",
                    IsExpanded = true,
                    HorizontalAlignment = HorizontalAlignment.Stretch,
                    HorizontalContentAlignment = HorizontalAlignment.Stretch,
                    Content = cardContent
                });
            }
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Error, "读取设备列表失败", ex.Message);
        }
        finally
        {
            BusyRing.IsActive = false;
        }
    }

    private async Task RunActionAsync(Func<Task> action)
    {
        BusyRing.IsActive = true;
        try
        {
            await action();
            await LoadAsync();
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Error, "操作失败", ex.Message);
        }
        finally
        {
            BusyRing.IsActive = false;
        }
    }

    private async void RefreshBtn_Click(object sender, RoutedEventArgs e) => await LoadAsync();
}
