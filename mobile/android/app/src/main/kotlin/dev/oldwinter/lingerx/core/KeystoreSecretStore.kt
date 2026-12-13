package dev.oldwinter.lingerx.core

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Hardware-backed Android Keystore AES-256-GCM secret storage for host credentials,
 * bearer tokens, and Noise_XK static keys. Replaces deprecated security-crypto alpha
 * artifacts using standard API 26+ platform crypto APIs.
 */
class KeystoreSecretStore(
    context: Context,
    prefsFile: String = PREFS_FILE,
    private val keyAlias: String = KEY_ALIAS,
    private val syncCommit: Boolean = true,
) {

    private val prefs: SharedPreferences = context.applicationContext.getSharedPreferences(
        prefsFile,
        Context.MODE_PRIVATE,
    )
    private val lock = Any()

    fun get(key: String): ByteArray? = synchronized(lock) {
        val encoded = prefs.getString(storageKey(key), null) ?: return null
        val blob = runCatching { Base64.decode(encoded, Base64.NO_WRAP) }.getOrNull() ?: return null
        if (blob.size < 1 + GCM_IV_BYTES + 16) return null
        val version = blob[0]
        if (version != FORMAT_VERSION) return null

        val iv = blob.copyOfRange(1, 1 + GCM_IV_BYTES)
        val ciphertext = blob.copyOfRange(1 + GCM_IV_BYTES, blob.size)
        return runCatching {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateMasterKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
            cipher.updateAAD(key.toByteArray(StandardCharsets.UTF_8))
            cipher.doFinal(ciphertext)
        }.getOrNull()
    }

    fun set(key: String, value: ByteArray) = synchronized(lock) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateMasterKey())
        cipher.updateAAD(key.toByteArray(StandardCharsets.UTF_8))
        val iv = cipher.iv
        require(iv.size == GCM_IV_BYTES) { "Unexpected GCM IV length: ${iv.size}" }
        val ciphertext = cipher.doFinal(value)

        val out = ByteBuffer.allocate(1 + iv.size + ciphertext.size)
            .put(FORMAT_VERSION)
            .put(iv)
            .put(ciphertext)
            .array()
        val encoded = Base64.encodeToString(out, Base64.NO_WRAP)
        val editor = prefs.edit().putString(storageKey(key), encoded)
        if (syncCommit) {
            check(editor.commit()) { "Failed to persist encrypted secret" }
        } else {
            editor.apply()
        }
    }

    fun delete(key: String): Boolean = synchronized(lock) {
        val k = storageKey(key)
        if (!prefs.contains(k)) return false
        val editor = prefs.edit().remove(k)
        if (syncCommit) editor.commit() else editor.apply()
        return true
    }

    fun deleteByPrefix(prefix: String): Int = synchronized(lock) {
        val matching = prefs.all.keys.filter { encodedKey ->
            decodeStorageKey(encodedKey)?.startsWith(prefix) == true
        }
        if (matching.isEmpty()) return 0
        val editor = prefs.edit()
        matching.forEach { editor.remove(it) }
        if (syncCommit) editor.commit() else editor.apply()
        return matching.size
    }

    fun clearAll() {
        synchronized(lock) {
            if (prefs.all.isEmpty()) return
            val editor = prefs.edit().clear()
            if (syncCommit) editor.commit() else editor.apply()
        }
    }

    private fun storageKey(raw: String): String {
        val b64 = Base64.encodeToString(
            raw.toByteArray(StandardCharsets.UTF_8),
            Base64.NO_WRAP or Base64.URL_SAFE,
        )
        return "sec_$b64"
    }

    private fun decodeStorageKey(encodedKey: String): String? {
        if (!encodedKey.startsWith("sec_")) return null
        return runCatching {
            String(
                Base64.decode(encodedKey.removePrefix("sec_"), Base64.NO_WRAP or Base64.URL_SAFE),
                StandardCharsets.UTF_8,
            )
        }.getOrNull()
    }

    private fun getOrCreateMasterKey(): SecretKey {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = ks.getEntry(keyAlias, null) as? KeyStore.SecretKeyEntry
        if (existing != null) {
            return existing.secretKey
        }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "dev.oldwinter.lingerx.core.secrets.v1"
        private const val PREFS_FILE = "linger_keystore_secrets_v1"
        const val DRAFTS_KEY_ALIAS = "dev.oldwinter.lingerx.core.drafts.v1"
        const val DRAFTS_PREFS_FILE = "linger_keystore_drafts_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val FORMAT_VERSION: Byte = 1
        private const val GCM_IV_BYTES = 12
        private const val GCM_TAG_BITS = 128
    }
}
