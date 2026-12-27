using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using MistakeBook.Setup.Models;
using MistakeBook.Setup.Services;

namespace MistakeBook.Setup.Views;

public sealed partial class BackupsPage : Page
{
    private List<PhoneDto> _phones = new();

    public BackupsPage()
    {
        InitializeComponent();
        SetupCoreService.Shared.AutoBackupUpdated += OnAutoBackupUpdated;
        Loaded += async (_, _) => await LoadAsync();
        Unloaded += (_, _) => SetupCoreService.Shared.AutoBackupUpdated -= OnAutoBackupUpdated;
    }

    private void OnAutoBackupUpdated(AutoBackupPullResultDto result)
    {
        DispatcherQueue.TryEnqueue(async () =>
        {
            ShowBanner(InfoBarSeverity.Success, "已自动拉取新备份", $"已从「{result.DeviceName}」归档并校验最新备份。");
            await LoadAsync();
        });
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
        BackupsListPanel.Children.Clear();
        try
        {
            try
            {
                _phones = await SetupCoreService.Shared.ListPhonesAsync();
            }
            catch
            {
                _phones = new();
            }
            TargetDeviceCombo.Items.Clear();
            foreach (var p in _phones)
            {
                TargetDeviceCombo.Items.Add($"{p.Name} ({p.Connection})");
            }
            if (_phones.Count > 0) TargetDeviceCombo.SelectedIndex = 0;

            var backups = await SetupCoreService.Shared.ListLocalBackupsAsync();
            if (backups.Count == 0)
            {
                BackupsListPanel.Children.Add(new InfoBar
                {
                    IsOpen = true,
                    IsClosable = false,
                    Severity = InfoBarSeverity.Informational,
                    Title = "暂无本地自动备份",
                    Message = "当 iPhone 端「错题本」生成自动备份并连接电脑后，此处会自动显示归档记录。"
                });
                return;
            }

            foreach (var entry in backups)
            {
                var dt = DateTimeOffset.FromUnixTimeSeconds(entry.CreatedAt).ToLocalTime();
                var sizeMb = entry.Size / (1024.0 * 1024.0);
                var shortSha = entry.Sha256.Length >= 12 ? entry.Sha256[..12] : entry.Sha256;

                var body = new StackPanel { Spacing = 6 };
                body.Children.Add(new TextBlock
                {
                    Text = $"文件：{entry.FileName} · 大小：{sizeMb:F2} MB · SHA-256：{shortSha}…",
                    Foreground = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["TextFillColorSecondaryBrush"]
                });
                if (entry.QuestionCount.HasValue)
                {
                    body.Children.Add(new TextBlock
                    {
                        Text = $"错题数量：{entry.QuestionCount.Value} 条 · App 版本：{entry.AppVersion ?? "未知"}"
                    });
                }

                var pushBtn = new Button
                {
                    Content = "推送恢复到手机 (pending-restore.zip)",
                    HorizontalAlignment = HorizontalAlignment.Left
                };
                pushBtn.Click += async (_, _) => await PushRestoreAsync(entry);
                body.Children.Add(pushBtn);

                BackupsListPanel.Children.Add(new Expander
                {
                    Header = $"{entry.DeviceName} · {dt:yyyy-MM-dd HH:mm:ss}",
                    IsExpanded = false,
                    HorizontalAlignment = HorizontalAlignment.Stretch,
                    HorizontalContentAlignment = HorizontalAlignment.Stretch,
                    Content = body
                });
            }
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Error, "读取备份列表失败", ex.Message);
        }
        finally
        {
            BusyRing.IsActive = false;
        }
    }

    private async Task PushRestoreAsync(LocalBackupDto entry)
    {
        if (TargetDeviceCombo.SelectedIndex < 0 || TargetDeviceCombo.SelectedIndex >= _phones.Count)
        {
            ShowBanner(InfoBarSeverity.Warning, "请先选择目标设备", "请连接并选择一台要推送恢复包的 iPhone。");
            return;
        }

        var confirm = new ContentDialog
        {
            Title = "确认推送恢复包",
            Content = $"将把「{entry.FileName}」原子写入目标设备沙盒 /Documents/AutoBackup/pending-restore.zip，在手机端打开「错题本」即可一键恢复。",
            PrimaryButtonText = "确认推送",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Close,
            XamlRoot = XamlRoot
        };
        if (await confirm.ShowAsync() != ContentDialogResult.Primary) return;

        var phone = _phones[TargetDeviceCombo.SelectedIndex];
        BusyRing.IsActive = true;
        try
        {
            var res = await SetupCoreService.Shared.PushBackupToDeviceAsync(phone.Udid, entry.Path);
            ShowBanner(InfoBarSeverity.Success, "推送成功", $"已写入 {res.SandboxPath}（{res.Size} 字节）。");
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Error, "推送恢复包失败", ex.Message);
        }
        finally
        {
            BusyRing.IsActive = false;
        }
    }

    private async void PullNowBtn_Click(object sender, RoutedEventArgs e)
    {
        BusyRing.IsActive = true;
        try
        {
            var results = await SetupCoreService.Shared.PollAutoBackupAsync();
            var pulled = results.Count(r => r.Status == "pulled");
            var upToDate = results.Count(r => r.Status == "up_to_date");
            ShowBanner(InfoBarSeverity.Informational, "自动备份检查完成",
                $"新拉取 {pulled} 份，已是最新 {upToDate} 台（缺失容器已静默跳过）。");
            await LoadAsync();
        }
        catch (Exception ex)
        {
            ShowBanner(InfoBarSeverity.Error, "自动备份检查失败", ex.Message);
        }
        finally
        {
            BusyRing.IsActive = false;
        }
    }

    private async void RefreshBtn_Click(object sender, RoutedEventArgs e) => await LoadAsync();
}
