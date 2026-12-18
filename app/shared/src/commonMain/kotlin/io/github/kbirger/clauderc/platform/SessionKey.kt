package io.github.kbirger.clauderc.platform

import io.github.kbirger.clauderc.device.DeviceKey

/**
 * The phone's session key: an EC P-256 key in the phone's key store that signs a short proof for each call of the
 * app (spec 2026-12-16, decision 2). The hub ties the app's session to it, so a copied session is useless elsewhere.
 * It needs no prompt: it proves the phone, not the owner. Approvals use [DeviceKeys].
 */
interface SessionKey {
    /** The public half. Makes the key when the phone has none. */
    suspend fun publicKey(): DeviceKey

    /** Signs [bytes] with ES256. Returns the 64-byte `r || s` of a JWS. */
    suspend fun sign(bytes: ByteArray): ByteArray

    /** Deletes the key. The next login makes a new one. */
    suspend fun remove()
}
