package io.github.kbirger.clauderc.keys

import android.content.SharedPreferences
import android.security.keystore.KeyPermanentlyInvalidatedException
import androidx.biometric.BiometricPrompt
import io.github.kbirger.clauderc.crypto.P256_COORDINATE_BYTES
import io.github.kbirger.clauderc.crypto.derToRaw
import io.github.kbirger.clauderc.crypto.fixedLength
import io.github.kbirger.clauderc.device.DeviceKey
import io.github.kbirger.clauderc.platform.DeviceKeys
import io.github.kbirger.clauderc.platform.DeviceKeysInfo
import io.github.kbirger.clauderc.platform.KeyPrompt
import io.github.kbirger.clauderc.platform.KeysGone
import io.github.kbirger.clauderc.store.commitOrFail
import java.security.KeyStore
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.ECPublicKey
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.io.encoding.Base64

private const val SLOT_SECRET_BYTES = 32
private const val GCM_TAG_BITS = 128
private const val SEALED_SECRET = "sealedSecret"
private const val SEALED_IV = "sealedIv"
private const val STRONG_BOX = "strongBox"
private val URL_BASE64 = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

/**
 * The phone's keys in Android Keystore. Both keys need the owner for each use, through [unlocker]. The slot secret is
 * kept only sealed by the vault key, in [store] (the app's private preferences). The store also remembers that keys
 * were made, so a key that Android wiped shows as [KeysGone] and not as a phone that was never set up.
 */
class KeystoreDeviceKeys(
    private val store: SharedPreferences,
    private val unlocker: KeyUnlocker,
) : DeviceKeys {
    private val keyStore: KeyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    override suspend fun create(prompt: KeyPrompt): ByteArray {
        check(!keyStore.containsAlias(SIGNING_ALIAS) && !store.contains(SEALED_SECRET)) { "The keys exist" }
        val strongBox = generateKeys(keyStore)
        val secret = ByteArray(SLOT_SECRET_BYTES).also { SecureRandom().nextBytes(it) }
        var sealed = false
        try {
            seal(secret, prompt, strongBox)
            sealed = true
            return secret
        } finally {
            if (!sealed) {
                secret.fill(0)
                deleteKeys()
            }
        }
    }

    private suspend fun seal(
        secret: ByteArray,
        prompt: KeyPrompt,
        strongBox: Boolean,
    ) {
        val cipher = Cipher.getInstance(AES_GCM).apply { init(Cipher.ENCRYPT_MODE, key<SecretKey>(VAULT_ALIAS)) }
        val opened = unlocker.unlock(BiometricPrompt.CryptoObject(cipher), prompt).cipher ?: cipher
        val sealed = opened.doFinal(secret)
        // On disk before the join goes on, or a crash loses the slot.
        store.commitOrFail("save its key") {
            putString(SEALED_SECRET, URL_BASE64.encode(sealed))
            putString(SEALED_IV, URL_BASE64.encode(opened.iv))
            putBoolean(STRONG_BOX, strongBox)
        }
    }

    override suspend fun publicKey(): DeviceKey? {
        if (!store.contains(SEALED_SECRET)) {
            return null
        }
        val certificate = keyStore.getCertificate(SIGNING_ALIAS) ?: throw KeysGone()
        val point = (certificate.publicKey as ECPublicKey).w
        return DeviceKey(
            crv = "P-256",
            kty = "EC",
            xCoordinate = URL_BASE64.encode(fixedLength(point.affineX.toByteArray(), P256_COORDINATE_BYTES)),
            yCoordinate = URL_BASE64.encode(fixedLength(point.affineY.toByteArray(), P256_COORDINATE_BYTES)),
        )
    }

    override suspend fun sign(
        bytes: ByteArray,
        prompt: KeyPrompt,
    ): ByteArray {
        val signature =
            keysGoneOnWipe { Signature.getInstance(ES256).apply { initSign(key<PrivateKey>(SIGNING_ALIAS)) } }
        val opened = unlocker.unlock(BiometricPrompt.CryptoObject(signature), prompt).signature ?: signature
        opened.update(bytes)
        return derToRaw(opened.sign())
    }

    override suspend fun slotSecret(prompt: KeyPrompt): ByteArray {
        val sealed = store.getString(SEALED_SECRET, null) ?: error("No keys yet")
        val iv = URL_BASE64.decode(store.getString(SEALED_IV, null) ?: throw KeysGone())
        val cipher =
            keysGoneOnWipe {
                Cipher
                    .getInstance(
                        AES_GCM,
                    ).apply {
                        init(
                            Cipher.DECRYPT_MODE,
                            key<SecretKey>(VAULT_ALIAS),
                            GCMParameterSpec(GCM_TAG_BITS, iv),
                        )
                    }
            }
        val opened = unlocker.unlock(BiometricPrompt.CryptoObject(cipher), prompt).cipher ?: cipher
        return opened.doFinal(URL_BASE64.decode(sealed))
    }

    override suspend fun remove() {
        deleteKeys()
    }

    override suspend fun info(): DeviceKeysInfo? =
        if (store.contains(SEALED_SECRET)) DeviceKeysInfo(strongBox = store.getBoolean(STRONG_BOX, false)) else null

    /** A missing key after setup means that Android wiped it. Before setup it is a plain error. */
    private inline fun <reified T> key(alias: String): T =
        keyStore.getKey(alias, null) as? T
            ?: throw if (store.contains(SEALED_SECRET)) KeysGone() else IllegalStateException("No keys yet")

    private fun deleteKeys() {
        deleteKeyEntries(keyStore)
        store.commitOrFail("forget its keys") { clear() }
    }

    private companion object {
        const val AES_GCM = "AES/GCM/NoPadding"
        const val ES256 = "SHA256withECDSA"
    }
}

/** Android throws KeyPermanentlyInvalidatedException at init when a key can no longer be used. */
private inline fun <T> keysGoneOnWipe(block: () -> T): T =
    try {
        block()
    } catch (invalidated: KeyPermanentlyInvalidatedException) {
        throw KeysGone(invalidated)
    }
