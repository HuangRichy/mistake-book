using Microsoft.Windows.AppNotifications;
using Microsoft.Windows.AppNotifications.Builder;
using MistakeBook.Setup.Models;

namespace MistakeBook.Setup.Services;

/// <summary>
/// Sends Windows Toast notifications for devices within the 24-hour signing expiry window.
/// </summary>
public static class ExpiryNotificationService
{
    private static readonly HashSet<string> NotifiedKeys = new(StringComparer.OrdinalIgnoreCase);

    public static void TryRegister()
    {
        try
        {
            AppNotificationManager.Default.Register();
        }
        catch
        {
            // Registration may fail gracefully on older environments without AUMID shortcut
        }
    }

    public static void NotifyDueDevices(IEnumerable<ExpiryReminderDto> reminders)
    {
        foreach (var rem in reminders)
        {
            if (!rem.DueSoon) continue;
            var key = $"{rem.Udid}:{rem.ExpiresAt}";
            if (!NotifiedKeys.Add(key)) continue;

            var body = rem.Expired
                ? $"「{rem.PhoneName}」的自签名证书已过期，请连接 USB 或在同一 Wi-Fi 下点击无线续签。"
                : $"「{rem.PhoneName}」的自签名证书将在约 {rem.HoursRemaining} 小时后过期，建议尽快续签。";

            try
            {
                var toast = new AppNotificationBuilder()
                    .AddText("错题本续签提醒")
                    .AddText(body)
                    .BuildNotification();
                AppNotificationManager.Default.Show(toast);
            }
            catch
            {
                // Non-fatal if OS notification pipeline is disabled
            }
        }
    }
}
