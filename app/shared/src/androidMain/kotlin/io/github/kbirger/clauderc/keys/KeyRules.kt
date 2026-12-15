package io.github.kbirger.clauderc.keys

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.spec.ECGenParameterSpec

// The rules of the two Keystore keys (decisions 2 and 15 of the app spec), as plain data so that host tests can read
// them. toSpec() turns them into the KeyGenParameterSpec that Android takes.

/** A strong biometric or the device PIN, for each use. */
const val KEY_AUTHENTICATORS = KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL

/** A timeout of 0 means that every use needs its own check, bound to it through a CryptoObject. */
const val PER_USE_TIMEOUT = 0

internal const val SIGNING_ALIAS = "clauderc-signing"
internal const val VAULT_ALIAS = "clauderc-vault"

private const val AES_KEY_BITS = 256

/** The settings of one Keystore key. */
internal data class KeyRules(
    val alias: String,
    val algorithm: String,
    val purposes: Int,
    val authenticators: Int = KEY_AUTHENTICATORS,
    val timeoutSeconds: Int = PER_USE_TIMEOUT,
    val invalidatedByBiometricEnrollment: Boolean = false,
)

/** The signing key: EC P-256, ES256 (SHA-256 digests). */
internal val SIGNING_RULES =
    KeyRules(alias = SIGNING_ALIAS, algorithm = KeyProperties.KEY_ALGORITHM_EC, purposes = KeyProperties.PURPOSE_SIGN)

/** The vault key: AES-256-GCM, which seals the 32-byte slot secret. */
internal val VAULT_RULES =
    KeyRules(
        alias = VAULT_ALIAS,
        algorithm = KeyProperties.KEY_ALGORITHM_AES,
        purposes = KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
    )

/** The spec of the key, in StrongBox when [strongBox] is true. */
internal fun KeyRules.toSpec(strongBox: Boolean): KeyGenParameterSpec {
    val builder =
        KeyGenParameterSpec
            .Builder(alias, purposes)
            .setUserAuthenticationRequired(true)
            .setUserAuthenticationParameters(timeoutSeconds, authenticators)
            .setInvalidatedByBiometricEnrollment(invalidatedByBiometricEnrollment)
            .setIsStrongBoxBacked(strongBox)
    if (algorithm == KeyProperties.KEY_ALGORITHM_EC) {
        builder.setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1")).setDigests(KeyProperties.DIGEST_SHA256)
    } else {
        builder
            .setKeySize(AES_KEY_BITS)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
    }
    return builder.build()
}
