pub mod backup;
pub mod ffi;
pub mod health;
pub mod pairing;
pub mod redaction;
pub mod release;
pub mod service;
pub mod state;

pub use backup::{
    AutoBackupPullResult, BackupMeta, LocalBackupEntry, MAX_RETAINED_BACKUPS, PushRestoreResult,
};
pub use health::WindowsDriverHealth;
pub use redaction::{humanize_sideload_error, redact_sensitive_text};
pub use release::{
    DesktopSelfUpdateInfo, DesktopUpdateDownloadResult, DualUpdateCheckResult, DualUpdateTarget,
    ReleaseInfo, match_desktop_asset_name,
};
pub use state::{
    AppSettings, AppState, BUNDLE_ID, DeviceRecord, ExpiryReminder, GITHUB_REPO,
    compute_expiry_reminders, is_setup_tag,
};
