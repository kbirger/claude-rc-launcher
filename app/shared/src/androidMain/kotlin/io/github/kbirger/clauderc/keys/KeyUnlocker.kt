package io.github.kbirger.clauderc.keys

import androidx.biometric.BiometricManager.Authenticators
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import io.github.kbirger.clauderc.platform.KeyPrompt
import io.github.kbirger.clauderc.platform.KeyUseCancelled
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Asks the owner to allow one use of a key, and gives back the crypto object that the check opened. */
fun interface KeyUnlocker {
    suspend fun unlock(
        crypto: BiometricPrompt.CryptoObject,
        prompt: KeyPrompt,
    ): BiometricPrompt.CryptoObject
}

/** The system biometric prompt, with the device PIN as the other choice, shown over the app's activity. */
class BiometricKeyUnlocker(
    private val activity: () -> FragmentActivity,
) : KeyUnlocker {
    override suspend fun unlock(
        crypto: BiometricPrompt.CryptoObject,
        prompt: KeyPrompt,
    ): BiometricPrompt.CryptoObject =
        withContext(Dispatchers.Main) {
            val host = activity()
            suspendCancellableCoroutine { continuation ->
                val callback =
                    object : BiometricPrompt.AuthenticationCallback() {
                        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                            val opened = result.cryptoObject
                            if (opened == null) {
                                continuation.resumeWithException(KeyUseCancelled("The check gave no key"))
                            } else {
                                continuation.resume(opened)
                            }
                        }

                        override fun onAuthenticationError(
                            errorCode: Int,
                            errString: CharSequence,
                        ) {
                            continuation.resumeWithException(KeyUseCancelled(errString.toString()))
                        }
                    }
                val biometricPrompt = BiometricPrompt(host, ContextCompat.getMainExecutor(host), callback)
                continuation.invokeOnCancellation { biometricPrompt.cancelAuthentication() }
                biometricPrompt.authenticate(promptInfo(prompt), crypto)
            }
        }

    private fun promptInfo(prompt: KeyPrompt): BiometricPrompt.PromptInfo =
        BiometricPrompt.PromptInfo
            .Builder()
            .setTitle(prompt.title)
            .setSubtitle(prompt.subtitle)
            .setAllowedAuthenticators(Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL)
            .build()
}
