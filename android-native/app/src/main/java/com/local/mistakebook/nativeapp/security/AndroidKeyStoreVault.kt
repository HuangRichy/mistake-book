package com.local.mistakebook.nativeapp.security

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.KeyStore
import java.util.regex.Pattern
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Hardware-backed secret vault using AES-256-GCM keys stored in AndroidKeyStore.
 * Secrets are written atomically to an app-private encrypted JSON store (never plaintext SharedPreferences or logs).
 */
class AndroidKeyStoreVault(context: Context) {

    private val appContext = context.applicationContext
    private val storeFile = File(appContext.noBackupFilesDir, "vault_secrets.enc")
    private val tempFile = File(appContext.noBackupFilesDir, "vault_secrets.enc.tmp")
    private val backupFile = File(appContext.noBackupFilesDir, "vault_secrets.enc.bak")
    private val lock = Any()

    fun isAvailable(): Boolean = runCatching {
        ensureSecretKey() != null
    }.getOrDefault(false)

    fun setSecret(key: String, value: String): Boolean {
        if (!isValidKey(key)) return false
        synchronized(lock) {
            val hadBackup = try {
                createBackupLocked()
            } catch (_: Throwable) {
                deleteQuietly(tempFile)
                deleteQuietly(backupFile)
                return false
            }
            var wroteStore = false
            var verified = false
            return try {
                val map = readMapLocked()
                map.put(key, value)
                writeMapLocked(map)
                wroteStore = true
                // Verify-before-success readback check
                verified = readMapLocked().optString(key, null) == value
                verified
            } catch (_: Throwable) {
                verified = false
                false
            } finally {
                deleteQuietly(tempFile)
                if (verified) {
                    deleteQuietly(backupFile)
                } else if (wroteStore) {
                    rollbackFromBackupLocked(hadBackup)
                } else {
                    deleteQuietly(backupFile)
                }
            }
        }
    }

    fun getSecret(key: String): String? {
        if (!isValidKey(key)) return null
        synchronized(lock) {
            return runCatching {
                val map = readMapLocked()
                if (map.has(key) && !map.isNull(key)) map.getString(key) else null
            }.getOrNull()
        }
    }

    fun deleteSecret(key: String): Boolean {
        if (!isValidKey(key)) return false
        synchronized(lock) {
            val hadBackup = try {
                createBackupLocked()
            } catch (_: Throwable) {
                deleteQuietly(tempFile)
                deleteQuietly(backupFile)
                return false
            }
            var wroteStore = false
            var verified = false
            return try {
                val map = readMapLocked()
                map.remove(key)
                writeMapLocked(map)
                wroteStore = true
                // Verify-before-success readback check
                val readback = readMapLocked()
                verified = !readback.has(key) || readback.isNull(key)
                verified
            } catch (_: Throwable) {
                verified = false
                false
            } finally {
                deleteQuietly(tempFile)
                if (verified) {
                    deleteQuietly(backupFile)
                } else if (wroteStore) {
                    rollbackFromBackupLocked(hadBackup)
                } else {
                    deleteQuietly(backupFile)
                }
            }
        }
    }

    fun listKeys(): List<String> = synchronized(lock) {
        runCatching {
            val map = readMapLocked()
            val out = ArrayList<String>()
            val iter = map.keys()
            while (iter.hasNext()) {
                out.add(iter.next())
            }
            out.sorted()
        }.getOrDefault(emptyList())
    }

    private fun readMapLocked(): JSONObject {
        if (!storeFile.exists()) return JSONObject()
        val raw = storeFile.readText(StandardCharsets.UTF_8).trim()
        if (raw.isEmpty()) return JSONObject()
        val envelope = JSONObject(raw)
        val ivBytes = Base64.decode(envelope.getString("iv"), Base64.NO_WRAP)
        val cipherBytes = Base64.decode(envelope.getString("ct"), Base64.NO_WRAP)
        val secretKey = ensureSecretKey() ?: error("AndroidKeyStore key unavailable")
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(GCM_TAG_BITS, ivBytes))
        val plaintext = cipher.doFinal(cipherBytes)
        return JSONObject(String(plaintext, StandardCharsets.UTF_8))
    }

    private fun writeMapLocked(map: JSONObject) {
        val secretKey = ensureSecretKey() ?: error("AndroidKeyStore key unavailable")
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey)
        val plaintext = map.toString().toByteArray(StandardCharsets.UTF_8)
        val cipherBytes = try {
            cipher.doFinal(plaintext)
        } finally {
            plaintext.fill(0)
        }
        val envelope = JSONObject()
            .put("v", 1)
            .put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .put("ct", Base64.encodeToString(cipherBytes, Base64.NO_WRAP))

        storeFile.parentFile?.mkdirs()
        val envelopeBytes = envelope.toString().toByteArray(StandardCharsets.UTF_8)
        try {
            FileOutputStream(tempFile).use { fos ->
                fos.write(envelopeBytes)
                fos.flush()
                fos.fd.sync()
            }
            atomicReplace(tempFile, storeFile)
        } catch (err: Throwable) {
            deleteQuietly(tempFile)
            throw err
        }
    }

    private fun createBackupLocked(): Boolean {
        deleteQuietly(backupFile)
        if (!storeFile.exists()) return false
        storeFile.parentFile?.mkdirs()
        FileInputStream(storeFile).use { input ->
            FileOutputStream(backupFile).use { output ->
                input.copyTo(output)
                output.flush()
                output.fd.sync()
            }
        }
        return true
    }

    private fun rollbackFromBackupLocked(hadBackup: Boolean) {
        if (hadBackup && backupFile.exists()) {
            runCatching { atomicReplace(backupFile, storeFile) }
                .onFailure { deleteQuietly(backupFile) }
        } else if (!hadBackup) {
            deleteQuietly(storeFile)
            deleteQuietly(backupFile)
        } else {
            deleteQuietly(backupFile)
        }
    }

    private fun atomicReplace(source: File, target: File) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                Files.move(
                    source.toPath(),
                    target.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (err: AtomicMoveNotSupportedException) {
                deleteQuietly(source)
                throw IOException("Atomic move not supported for vault store", err)
            }
        } else {
            // Pre-API 26: POSIX rename(2) within the same directory is atomic; never fall back to copyTo.
            if (!source.renameTo(target)) {
                deleteQuietly(source)
                throw IOException("Atomic rename failed for vault store")
            }
        }
    }

    private fun deleteQuietly(file: File) {
        runCatching { if (file.exists()) file.delete() }
    }

    private fun ensureSecretKey(): SecretKey? {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(KEY_ALIAS, null)
        if (existing is SecretKey) return existing

        val keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        keyGenerator.init(spec)
        return keyGenerator.generateKey()
    }

    private fun isValidKey(key: String): Boolean = KEY_PATTERN.matcher(key).matches()

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "mistakebook.native.vault.v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
        private val KEY_PATTERN: Pattern = Pattern.compile("^[a-zA-Z0-9._:-]{1,128}$")

        const val KEY_GEMINI_API = "ai.gemini.apiKey"
        const val KEY_OPENAI_API = "ai.openai.apiKey"
        const val KEY_WEBDAV_PASSWORD = "sync.webdav.password"
        const val KEY_SUPABASE_ANON = "sync.supabase.anonKey"
    }
}
