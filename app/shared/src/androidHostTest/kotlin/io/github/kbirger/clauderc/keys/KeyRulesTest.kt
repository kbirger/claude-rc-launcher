package io.github.kbirger.clauderc.keys

import android.security.keystore.KeyProperties
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals

class KeyRulesTest {
    @Test
    fun bothKeysNeedTheOwnerForEachUse() {
        for (rules in listOf(SIGNING_RULES, VAULT_RULES)) {
            assertEquals(0, rules.timeoutSeconds, rules.alias)
            assertEquals(
                KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL,
                rules.authenticators,
            )
        }
    }

    @Test
    fun aNewFingerprintDoesNotWipeTheKeys() {
        assertEquals(false, SIGNING_RULES.invalidatedByBiometricEnrollment)
        assertEquals(false, VAULT_RULES.invalidatedByBiometricEnrollment)
    }

    @Test
    fun theSigningKeyOnlySignsAndTheVaultKeyOnlySeals() {
        assertEquals(KeyProperties.KEY_ALGORITHM_EC, SIGNING_RULES.algorithm)
        assertEquals(KeyProperties.PURPOSE_SIGN, SIGNING_RULES.purposes)
        assertEquals(KeyProperties.KEY_ALGORITHM_AES, VAULT_RULES.algorithm)
        assertEquals(KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT, VAULT_RULES.purposes)
        assertNotEquals(SIGNING_RULES.alias, VAULT_RULES.alias)
    }
}
