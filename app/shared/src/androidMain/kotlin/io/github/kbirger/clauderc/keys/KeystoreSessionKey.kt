package io.github.kbirger.clauderc.keys

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import io.github.kbirger.clauderc.crypto.P256_COORDINATE_BYTES
import io.github.kbirger.clauderc.crypto.derToRaw
import io.github.kbirger.clauderc.crypto.fixedLength
import io.github.kbirger.clauderc.device.DeviceKey
import io.github.kbirger.clauderc.platform.SessionKey
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import kotlin.io.encoding.Base64

internal const val SESSION_ALIAS = "clauderc-session"

private val URL_BASE64 = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

/**
 * The session key in Android Keystore (TEE): EC P-256, no prompt, never leaves the phone. It signs the proof of each
 * call. A key without user auth survives a change of the screen lock.
 */
class KeystoreSessionKey : SessionKey {
    private val keyStore: KeyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    override suspend fun publicKey(): DeviceKey {
        val point = (certificate().publicKey as ECPublicKey).w
        return DeviceKey(
            crv = "P-256",
            kty = "EC",
            xCoordinate = URL_BASE64.encode(fixedLength(point.affineX.toByteArray(), P256_COORDINATE_BYTES)),
            yCoordinate = URL_BASE64.encode(fixedLength(point.affineY.toByteArray(), P256_COORDINATE_BYTES)),
        )
    }

    override suspend fun sign(bytes: ByteArray): ByteArray {
        certificate()
        val signature =
            Signature
                .getInstance(
                    ES256,
                ).apply { initSign(keyStore.getKey(SESSION_ALIAS, null) as PrivateKey) }
        signature.update(bytes)
        return derToRaw(signature.sign())
    }

    override suspend fun remove() {
        keyStore.deleteEntry(SESSION_ALIAS)
    }

    @Synchronized
    private fun certificate() =
        keyStore.getCertificate(SESSION_ALIAS) ?: run {
            generate()
            keyStore.getCertificate(SESSION_ALIAS)
        }

    private fun generate() {
        val spec =
            KeyGenParameterSpec
                .Builder(SESSION_ALIAS, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .build()
        KeyPairGenerator
            .getInstance(KeyProperties.KEY_ALGORITHM_EC, ANDROID_KEYSTORE)
            .apply { initialize(spec) }
            .generateKeyPair()
    }

    private companion object {
        const val ES256 = "SHA256withECDSA"
    }
}
