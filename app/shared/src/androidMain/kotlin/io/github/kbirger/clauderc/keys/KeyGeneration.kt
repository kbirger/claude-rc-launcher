package io.github.kbirger.clauderc.keys

import android.security.keystore.StrongBoxUnavailableException
import java.security.KeyPairGenerator
import java.security.KeyStore
import javax.crypto.KeyGenerator

internal const val ANDROID_KEYSTORE = "AndroidKeyStore"

/** Makes both keys, in StrongBox when the phone has one, else in the TEE. Returns whether they are in StrongBox. */
internal fun generateKeys(keyStore: KeyStore): Boolean =
    try {
        generate(strongBox = true)
        true
    } catch (ignoredUnavailable: StrongBoxUnavailableException) {
        deleteKeyEntries(keyStore)
        generate(strongBox = false)
        false
    }

internal fun deleteKeyEntries(keyStore: KeyStore) {
    keyStore.deleteEntry(SIGNING_ALIAS)
    keyStore.deleteEntry(VAULT_ALIAS)
}

private fun generate(strongBox: Boolean) {
    KeyPairGenerator
        .getInstance(SIGNING_RULES.algorithm, ANDROID_KEYSTORE)
        .apply { initialize(SIGNING_RULES.toSpec(strongBox)) }
        .generateKeyPair()
    KeyGenerator
        .getInstance(VAULT_RULES.algorithm, ANDROID_KEYSTORE)
        .apply { init(VAULT_RULES.toSpec(strongBox)) }
        .generateKey()
}
