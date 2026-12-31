import Foundation

struct CoreEnvelope<T: Decodable>: Decodable {
    let ok: Bool
    let data: T?
    let error: CoreErrorPayload?
}

struct CoreErrorPayload: Decodable, LocalizedError {
    let kind: String
    let message: String

    var errorDescription: String? { message }
}

struct EmptyData: Decodable {}

struct AppInfoDTO: Codable {
    let version: String
    let os: String
    let arch: String
    let data_dir: String
    let backup_dir: String
    let repo: String
    let bundle_id: String
    let default_anisette_url: String
}

struct PhoneDTO: Codable, Identifiable, Hashable {
    var id: String { udid }
    let udid: String
    let name: String
    let ios: String
    let connection: String
    let has_usb: Bool
    let has_wifi: Bool
    let supports_wireless_renew: Bool
    let paired: Bool
    let locked: Bool
    let expires_at: Int64?
    let hours_remaining: Int64?
    let needs_renewal_reminder: Bool
    let last_backup_at: Int64?
}

struct AccountDTO: Codable {
    let signed_in: Bool
    let apple_id: String?
}

struct AppSettingsDTO: Codable {
    var github_mirror: String
    var anisette_url: String
    var update_channel: String
    var auto_check_updates: Bool
    var ignored_setup_version: String?
    var auto_backup_enabled: Bool
    var expiry_reminders_enabled: Bool
    var backdrop_mode: String?
}

struct DeviceRecordDTO: Codable, Identifiable {
    var id: String { udid }
    let udid: String
    let phone_name: String
    let ios: String
    let apple_id: String
    let release_tag: String
    let signed_at: Int64
    let expires_at: Int64
    let paid_team: Bool
    let pairing_injected: Bool
    let installed_bundle_id: String?
    let last_connection: String?
    let last_backup_at: Int64?
}

struct ExpiryReminderDTO: Codable, Identifiable {
    var id: String { udid }
    let udid: String
    let phone_name: String
    let signed_at: Int64
    let expires_at: Int64
    let seconds_remaining: Int64
    let hours_remaining: Int64
    let expired: Bool
    let due_soon: Bool
    let paid_team: Bool
}

struct LocalBackupDTO: Codable, Identifiable {
    let id: String
    let device_name: String
    let file_name: String
    let path: String
    let created_at: Int64
    let size: UInt64
    let sha256: String
    let question_count: UInt64?
    let app_version: String?
}

struct AutoBackupPullResultDTO: Codable {
    let status: String
    let udid: String
    let device_name: String
    let backup: LocalBackupDTO?
}

struct PushRestoreResultDTO: Codable {
    let udid: String
    let bundle_id: String
    let sandbox_path: String
    let size: UInt64
    let sha256: String
}

struct ProgressEventDTO: Codable {
    let source: String
    let text: String
    let pct: UInt32
}

struct TwoFactorEventDTO: Codable, Identifiable {
    var id: UInt64 { nonce }
    let nonce: UInt64
    let sms: Bool
    let hint: String
    let last_error: String?
}

struct CertItemDTO: Codable, Identifiable {
    var id: String { serial_number }
    let serial_number: String
    let name: String
    let machine_name: String
    let expiration_date: String
}

struct CertRevokeEventDTO: Codable, Identifiable {
    var id: UInt64 { nonce }
    let nonce: UInt64
    let certs: [CertItemDTO]
}

struct DesktopSelfUpdateInfoDTO: Codable {
    let has_update: Bool
    let current_version: String
    let latest_version: String
    let tag: String
    let channel: String
    let asset_name: String
    let download_url: String
    let size_bytes: UInt64
    let sha256: String?
    let sha256_official: Bool
    let release_notes: String
    let release_url: String
    let is_prerelease: Bool
}

struct DesktopUpdateDownloadResultDTO: Codable {
    let file_path: String
    let file_name: String
    let sha256: String
    let size_bytes: UInt64
}

struct DesktopUpdateProgressEventDTO: Codable {
    let percent: UInt32
    let downloaded_bytes: UInt64
    let total_bytes: UInt64
    let stage: String
    let message: String
}

enum SidebarSection: String, CaseIterable, Identifiable {
    case install = "一键安装"
    case devices = "我的设备"
    case backups = "自动备份"
    case settings = "设置"

    var id: String { rawValue }

    var systemImage: String {
        switch self {
        case .install: return "arrow.down.app"
        case .devices: return "iphone"
        case .backups: return "externaldrive.badge.icloud"
        case .settings: return "gearshape"
        }
    }
}
