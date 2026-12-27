import Foundation
import UserNotifications

enum ExpiryNotificationService {
    private static var notifiedKeys: Set<String> = []

    static func requestPermission() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    static func notifyDueDevices(_ reminders: [ExpiryReminderDTO]) {
        let center = UNUserNotificationCenter.current()
        for rem in reminders where rem.due_soon {
            let key = "\(rem.udid):\(rem.expires_at)"
            guard !notifiedKeys.contains(key) else { continue }
            notifiedKeys.insert(key)

            let content = UNMutableNotificationContent()
            content.title = "错题本续签提醒"
            if rem.expired {
                content.body = "「\(rem.phone_name)」的自签名证书已过期，请使用 USB 或 Wi-Fi 无线续签。"
            } else {
                content.body = "「\(rem.phone_name)」的自签名证书将在约 \(rem.hours_remaining) 小时后过期，建议尽快续签。"
            }
            content.sound = .default

            let request = UNNotificationRequest(
                identifier: "mistakebook-expiry-\(rem.udid)-\(rem.expires_at)",
                content: content,
                trigger: nil
            )
            center.add(request) { _ in }
        }
    }
}
