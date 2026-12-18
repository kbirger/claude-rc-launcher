package io.github.kbirger.clauderc.store

import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import io.github.kbirger.clauderc.platform.SecureStore
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.io.encoding.Base64

private const val ANDROID_KEYSTORE = "AndroidKeyStore"
private const val STORE_ALIAS = "clauderc-store"
private const val AES_GCM = "AES/GCM/NoPadding"
private const val AES_KEY_BITS = 256
private const val GCM_IV_BYTES = 12
private const val GCM_TAG_BITS = 128
private val URL_BASE64 = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

/**
 * The tokens and settings of the app, each value sealed with AES-256-GCM by a third Keystore key, which needs no
 * biometric (the app renews its login in the background, for Deny from a notification). Values sit in [preferences],
 * the app's private storage, as base64url of the IV and the sealed bytes.
 */
class KeystoreSecureStore(
    private val preferences: SharedPreferences,
) : SecureStore {
    private val keyStore: KeyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    override suspend fun read(name: String): String? {
        val stored = preferences.getString(name, null) ?: return null
        val bytes = URL_BASE64.decode(stored)
        val cipher = Cipher.getInstance(AES_GCM)
        cipher.init(Cipher.DECRYPT_MODE, storeKey(), GCMParameterSpec(GCM_TAG_BITS, bytes, 0, GCM_IV_BYTES))
        return cipher.doFinal(bytes, GCM_IV_BYTES, bytes.size - GCM_IV_BYTES).decodeToString()
    }

    override suspend fun write(
        name: String,
        value: String,
    ) {
        val cipher = Cipher.getInstance(AES_GCM).apply { init(Cipher.ENCRYPT_MODE, storeKey()) }
        val sealed = cipher.iv + cipher.doFinal(value.encodeToByteArray())
        preferences.commitOrFail("save $name") { putString(name, URL_BASE64.encode(sealed)) }
    }

    override suspend fun delete(name: String) {
        preferences.commitOrFail("delete $name") { remove(name) }
    }

    private fun storeKey(): SecretKey = keyStore.getKey(STORE_ALIAS, null) as? SecretKey ?: newStoreKey()

    private fun newStoreKey(): SecretKey {
        val spec =
            KeyGenParameterSpec
                .Builder(STORE_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(AES_KEY_BITS)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build()
        return KeyGenerator
            .getInstance(
                KeyProperties.KEY_ALGORITHM_AES,
                ANDROID_KEYSTORE,
            ).apply { init(spec) }
            .generateKey()
    }
}
