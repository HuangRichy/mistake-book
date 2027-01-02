#ifndef MISTAKEBOOK_SIGNER_H
#define MISTAKEBOOK_SIGNER_H

#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * Callback table for iOS Keychain persistence.
 * All returned string pointers from `get` must be allocated by the host and freed via `free_host_string`.
 */
typedef struct MbKeychainCallbacks {
    void *ctx;
    /** Stores key -> value (UTF-8). Returns true on success. */
    bool (*set)(void *ctx, const char *key, const char *value);
    /** Retrieves UTF-8 value for key, or NULL if not found. Caller frees via `free_host_string`. */
    char *(*get)(void *ctx, const char *key);
    /** Deletes key from Keychain. Returns true on success or if absent. */
    bool (*remove)(void *ctx, const char *key);
    /** Frees a string previously returned by `get`. */
    void (*free_host_string)(void *ctx, char *ptr);
} MbKeychainCallbacks;

/**
 * Progress callback invoked during offline signing preparation or loopback installation.
 * `stage` is an ASCII machine stage identifier (e.g. "verify", "sign", "upload", "install").
 * `message` is a human-readable UTF-8 status string.
 * `percent` is in [0, 100].
 */
typedef void (*MbProgressCallback)(
    void *ctx,
    const char *stage,
    const char *message,
    uint32_t percent
);

/**
 * Two-factor authentication callback invoked during `mb_signer_apple_sign_in`.
 * `event_json` is a UTF-8 JSON object:
 * { "nonce": u64, "sms": bool, "unknown": bool, "hint": string, "lastError": string|null, "numbers": [...] }
 * The host should collect user input and invoke `mb_signer_submit_2fa` with the same `nonce`.
 */
typedef void (*MbTwoFactorCallback)(
    void *ctx,
    const char *event_json
);

/**
 * Initializes the Rust signer runtime (rustls ring provider, error hooks, Keychain storage bridge).
 * Safe to call multiple times; subsequent calls update the Keychain callback table.
 */
void mb_signer_init(MbKeychainCallbacks callbacks);

/**
 * Frees any UTF-8 JSON string returned by `mb_signer_*` functions.
 */
void mb_signer_free_string(char *ptr);

/**
 * Probes pairing file validity and loopback (default 10.7.0.1) connectivity to lockdownd,
 * misagent, and installation_proxy.
 * Returns a heap-allocated JSON envelope: { "ok": bool, "data"?: ..., "error"?: { "code", "message" } }.
 */
char *mb_signer_check_loopback_and_pairing(
    const char *pairing_path,
    const char *loopback_ip
);

/**
 * Signs into an Apple account using GSA (SRP-6a + 2FA callback) and multi-node Anisette v3.
 * Credentials are zeroized in memory immediately after authentication and never logged.
 * Returns a heap-allocated JSON envelope.
 */
char *mb_signer_apple_sign_in(
    const char *apple_id,
    const char *password,
    const char *anisette_url,
    MbTwoFactorCallback twofa_cb,
    void *twofa_ctx
);

/**
 * Submits a 2FA response for an in-flight `mb_signer_apple_sign_in` call.
 * `action` is one of: "submit", "resend", "devices", "sms", "cancel".
 * Returns a heap-allocated JSON envelope.
 */
char *mb_signer_submit_2fa(
    uint64_t nonce,
    const char *action,
    const char *code,
    uint32_t number_id
);

/**
 * Signs out the active Apple session and clears cached certificate keys and Anisette state from Keychain.
 * Returns a heap-allocated JSON envelope.
 */
char *mb_signer_sign_out(void);

/**
 * Clears all legacy and current Anisette state entries from Keychain without touching certificates,
 * pairing files, or saved Apple credentials.
 * Returns a heap-allocated JSON envelope.
 */
char *mb_signer_reset_anisette_cache(void);

/**
 * Returns current in-memory Apple account sign-in status.
 * Returns a heap-allocated JSON envelope.
 */
char *mb_signer_get_account_status(void);

/**
 * Validates the unsigned IPA (ZIP magic + optional official SHA-256), fetches/reuses signing
 * certificate & provisioning profile, signs the bundle offline preserving the app's Bundle ID
 * & entitlements, and stages the prepared package into `<cache_dir>/prepared/`.
 * Does NOT install or kill the running app.
 * Returns a heap-allocated JSON envelope.
 */
char *mb_signer_prepare_signed_ipa(
    const char *ipa_path,
    const char *expected_sha256,
    const char *target_version,
    bool remove_extensions,
    const char *cache_dir,
    const char *pairing_path,
    const char *loopback_ip,
    MbProgressCallback progress_cb,
    void *progress_ctx
);

/**
 * Inspects `<cache_dir>/prepared/` and returns metadata if a valid prepared package is ready.
 * Returns a heap-allocated JSON envelope.
 */
char *mb_signer_get_prepared_info(const char *cache_dir);

/**
 * Removes any staged prepared package under `<cache_dir>/prepared/`.
 * Returns a heap-allocated JSON envelope.
 */
char *mb_signer_clear_prepared(const char *cache_dir);

/**
 * Verifies the staged prepared package integrity and installs it onto the device via
 * 10.7.0.1 loopback (AFC + installation_proxy). Only invoke after explicit user confirmation.
 * Returns a heap-allocated JSON envelope.
 */
char *mb_signer_install_prepared_ipa(
    const char *cache_dir,
    const char *pairing_path,
    const char *loopback_ip,
    MbProgressCallback progress_cb,
    void *progress_ctx
);

/**
 * Inspects a local `.ipa` file on disk using streaming ZIP reading (up to 1.5 GB, no full-file buffering).
 * Validates ZIP magic and rejects path-traversal entries, parses main Info.plist and PlugIns/*.appex,
 * and determines `isSelfUpdate` by comparing base Bundle IDs (stripping `.TEAMID` suffix).
 * Returns a heap-allocated JSON envelope.
 */
char *mb_signer_inspect_ipa(
    const char *ipa_path,
    const char *current_bundle_id
);

/**
 * Dual-mode local IPA signer/installer (skips GitHub SHA-256 check, keeps ZIP/signature validation):
 * - If `isSelfUpdate == true`: signs offline into `<cache_dir>/prepared/` without killing the running app.
 * - If `isSelfUpdate == false`: optionally removes `PlugIns/` extensions to save App IDs, signs with
 *   `.team_id` suffix, and directly installs via 10.7.0.1 loopback while reporting progress to 100%.
 * Returns a heap-allocated JSON envelope.
 */
char *mb_signer_sign_and_install_local_ipa(
    const char *ipa_path,
    const char *current_bundle_id,
    bool remove_extensions,
    const char *cache_dir,
    const char *pairing_path,
    const char *loopback_ip,
    MbProgressCallback progress_cb,
    void *progress_ctx
);

#ifdef __cplusplus
}
#endif

#endif /* MISTAKEBOOK_SIGNER_H */
