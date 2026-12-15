package io.github.kbirger.clauderc.platform

import io.github.kbirger.clauderc.device.DeviceKey

/** What the phone shows when a key use needs the owner: one prompt for one operation. */
data class KeyPrompt(
    val title: String,
    val subtitle: String,
)

/** Where the keys live: StrongBox when the phone has one, the TEE otherwise. */
data class DeviceKeysInfo(
    val strongBox: Boolean,
)

/**
 * The phone had keys and they are gone: Android wipes keys that need user auth when the screen lock is removed. The app
 * shows "This phone's keys are gone" and the setup again.
 */
class KeysGone(
    cause: Throwable? = null,
) : IllegalStateException("This phone's keys are gone", cause)

/** The owner closed the prompt, or the biometric check failed for good. Nothing was signed or opened. */
class KeyUseCancelled(
    reason: String,
) : IllegalStateException(reason)

/**
 * The phone's two keys: an EC P-256 signing key for sudo tickets, and an AES-GCM key that guards the 32 byte secret of
 * the phone's vault slot. Every use asks the owner, with a prompt bound to that one operation.
 */
interface DeviceKeys {
    /**
     * Makes both keys and the slot secret, and seals the secret after the owner confirms [prompt]. Returns the secret
     * once, for the pending slot; the caller zeroes it. Throws when keys exist.
     */
    suspend fun create(prompt: KeyPrompt): ByteArray

    /** The public half of the signing key. Null before `create`. Throws [KeysGone] when the keys were wiped. */
    suspend fun publicKey(): DeviceKey?

    /** Signs [bytes] with ES256 after the owner confirms [prompt]. Returns the 64-byte `r || s` of a JWS. */
    suspend fun sign(
        bytes: ByteArray,
        prompt: KeyPrompt,
    ): ByteArray

    /** The vault slot secret, unsealed after the owner confirms [prompt]. The caller zeroes it. */
    suspend fun slotSecret(prompt: KeyPrompt): ByteArray

    /** Deletes both keys and the sealed secret. */
    suspend fun remove()

    /** Null before `create`. */
    suspend fun info(): DeviceKeysInfo?
}
