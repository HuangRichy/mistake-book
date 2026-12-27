#ifndef SETUP_CORE_H
#define SETUP_CORE_H

#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Asynchronous event callback invoked by setup-core on background tasks.
 *
 * `event_name` is a UTF-8 NUL-terminated identifier, e.g.:
 *   - "progress"
 *   - "twofa-required"
 *   - "cert-revoke-required"
 *   - "pairing-clipboard-cleared"
 *   - "auto-backup-updated"
 *   - "expiry-reminder"
 *
 * `payload_json` is a UTF-8 NUL-terminated JSON object corresponding to the event.
 * Both pointers are only valid for the duration of the callback invocation; copy them
 * before returning if needed asynchronously.
 */
typedef void (*SetupCoreEventCallback)(
    void *ctx,
    const char *event_name,
    const char *payload_json
);

/**
 * Initializes the shared setup-core runtime (TLS provider, isideload, Tokio runtime,
 * and optional event callback). Safe to call multiple times; subsequent calls update
 * the event callback.
 *
 * Returns true on success.
 */
bool setup_core_init(SetupCoreEventCallback callback, void *ctx);

/**
 * Shuts down transient resources and clears any un-expired sensitive pairing URL
 * from the system clipboard if it has not been overwritten by the user.
 */
void setup_core_shutdown(void);

/**
 * Frees a UTF-8 string previously returned by any `setup_core_*` function.
 * Passing NULL is a safe no-op.
 */
void setup_core_free_string(char *ptr);

/**
 * Invokes a setup-core operation using a unified JSON-RPC boundary.
 *
 * `method` is a UTF-8 NUL-terminated command name (e.g. "app_info", "phones",
 * "pair_phone", "account", "sign_in", "submit_2fa", "submit_cert_revoke",
 * "sign_out", "latest_release", "release_by_tag", "check_updates", "get_settings",
 * "update_settings", "records", "forget_phone", "expiry_reminders", "install",
 * "wireless_renew", "inject_pairing_file", "export_pairing_file",
 * "copy_pairing_scheme_url", "poll_auto_backup", "list_local_backups",
 * "push_backup_to_device", "check_windows_driver_health", "redact_text",
 * "humanize_error").
 *
 * `args_json` is a UTF-8 JSON object string (may be NULL or "" for no arguments).
 *
 * Returns a heap-allocated UTF-8 JSON envelope:
 *   - Success: { "ok": true,  "data": <value> }
 *   - Failure: { "ok": false, "error": { "kind": "...", "message": "..." } }
 *
 * Caller MUST free the returned pointer with `setup_core_free_string`.
 */
char *setup_core_invoke(const char *method, const char *args_json);

/**
 * Convenience wrapper for `app_info`. Returns JSON envelope freed via `setup_core_free_string`.
 */
char *setup_core_app_info(void);

/**
 * Convenience wrapper for `phones`. Enumerates USB + Wi-Fi paired iPhones.
 * Returns JSON envelope freed via `setup_core_free_string`.
 */
char *setup_core_list_phones(void);

/**
 * Convenience wrapper for `check_windows_driver_health`.
 * Returns JSON envelope freed via `setup_core_free_string`.
 */
char *setup_core_check_driver_health(void);

/**
 * Convenience wrapper for `list_local_backups`.
 * `device_name` may be NULL or "" to list backups across all devices.
 * Returns JSON envelope freed via `setup_core_free_string`.
 */
char *setup_core_list_backups(const char *device_name);

/**
 * Convenience wrapper for `expiry_reminders`.
 * Returns JSON envelope freed via `setup_core_free_string`.
 */
char *setup_core_get_expiry_reminders(void);

/**
 * Convenience wrapper for `redact_text`.
 * Returns JSON envelope freed via `setup_core_free_string`.
 */
char *setup_core_redact_text(const char *input);

#ifdef __cplusplus
}
#endif

#endif /* SETUP_CORE_H */
