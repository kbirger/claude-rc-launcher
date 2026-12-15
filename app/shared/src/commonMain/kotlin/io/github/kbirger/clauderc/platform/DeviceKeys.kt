package io.github.kbirger.clauderc.platform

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
 * The phone's two keys: an EC P-256 signing key for sudo tickets, and an AES-GCM key that guards the 32 byte secret of
 * the phone's vault slot. Every use asks the owner, with a prompt bound to that one operation.
 */
interface DeviceKeys {
    /** Makes both keys. Throws when they exist. */
    suspend fun create()

    /** The public half of the signing key, as a JWK. Null before `create`. */
    suspend fun publicKey(): String?

    /** Signs `bytes` with ES256 after the owner confirms `prompt`. */
    suspend fun sign(
        bytes: ByteArray,
        prompt: KeyPrompt,
    ): ByteArray

    /** The vault slot secret, unsealed after the owner confirms `prompt`. The caller zeroes it. */
    suspend fun slotSecret(prompt: KeyPrompt): ByteArray

    /** Deletes both keys. */
    suspend fun remove()

    suspend fun info(): DeviceKeysInfo
}
