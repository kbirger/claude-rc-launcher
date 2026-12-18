package io.github.kbirger.clauderc.sudo

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.device.DeviceKey
import io.github.kbirger.clauderc.device.deviceId
import io.github.kbirger.clauderc.device.fingerprint
import io.github.kbirger.clauderc.device.shortFingerprint
import io.github.kbirger.clauderc.platform.DeviceKeys
import io.github.kbirger.clauderc.platform.KeyPrompt
import io.github.kbirger.clauderc.platform.KeyUseCancelled
import io.github.kbirger.clauderc.platform.KeysGone
import io.github.kbirger.clauderc.request.DecodedRequest
import io.github.kbirger.clauderc.request.DeviceChange
import io.github.kbirger.clauderc.request.RequestRefused
import io.github.kbirger.clauderc.request.SudoRequest
import io.github.kbirger.clauderc.request.decodeRequest

/** Where this phone stands as a sudo signer. [kid] is null when the phone has no keys. */
data class SudoStatus(
    val kid: String?,
    val enrolled: Boolean,
    val pendingAdd: Boolean,
)

/** The add that the phone began: the change to approve, and the short fingerprint to compare. */
data class Enrolled(
    val changeId: String,
    val shortFingerprint: String,
)

private const val NO_KEYS = "This phone has no keys yet. Join it on This phone first"

/**
 * The phone as a sudo signer (phase 3): it adds its signing key as a device, and signs the nonce of a sudo request or
 * device change after the owner confirms what the app decoded from it. It never signs a nonce that it cannot decode.
 */
class SudoSigner(
    client: HubClient,
    private val keys: DeviceKeys,
    private val nowSeconds: () -> Long,
) {
    private val api = SudoApi(client)

    suspend fun status(): SudoStatus {
        val kid = publicKeyOrNull()?.let(::deviceId) ?: return SudoStatus(null, enrolled = false, pendingAdd = false)
        val overview = api.overview()
        return SudoStatus(kid, overview.devices.any { it.kid == kid }, kid in overview.pendingAdds)
    }

    /** Begins the add of this phone as device [name]. Refuses a hub whose fingerprint is not the one of the key. */
    suspend fun enroll(name: String): Enrolled {
        val key = keys.publicKey() ?: error(NO_KEYS)
        val change = api.addDevice(name, null, key)
        val full = fingerprint(key)
        check(change.fingerprint == null || change.fingerprint == full) {
            "The hub's fingerprint does not match this phone's key. Do not approve the change ${change.id}"
        }
        return Enrolled(change.id, shortFingerprint(full))
    }

    /** Approves the request or change [id] on [route]. Answers done, or denied when the owner closes the prompt. */
    suspend fun approve(
        route: TicketRoute,
        id: String,
    ): String {
        val key = keys.publicKey() ?: error(NO_KEYS)
        val kid = deviceId(key)
        val overview = api.overview()
        val approver =
            overview.devices.firstOrNull { it.kid == kid }?.approver ?: error("This phone is not a sudo device yet")
        val nonce = nonceOf(route, id, overview) ?: error("This request no longer waits")
        val claims = TicketClaims(kid, approver, nonce, nowSeconds())
        val ticket = signed(claims, sudoPrompt(decoded(route, claims)))
        ticket?.let { api.postTicket(route, id, it) }
        return if (ticket == null) "denied" else "done"
    }

    /** The ticket of [claims], or null when the owner closes [prompt]. */
    private suspend fun signed(
        claims: TicketClaims,
        prompt: KeyPrompt,
    ): String? {
        val input = ticketSigningInput(claims)
        return try {
            ticketOf(input, keys.sign(input.encodeToByteArray(), prompt))
        } catch (ignoredCancel: KeyUseCancelled) {
            null
        }
    }

    private suspend fun nonceOf(
        route: TicketRoute,
        id: String,
        overview: DeviceOverview,
    ): String? =
        when (route) {
            TicketRoute.Request -> api.pendingSudo(id)?.nonce
            TicketRoute.Change -> overview.pendingChanges.firstOrNull { it.id == id }?.nonce
        }

    private suspend fun publicKeyOrNull(): DeviceKey? =
        try {
            keys.publicKey()
        } catch (ignoredGone: KeysGone) {
            null
        }
}

/**
 * The request in the nonce of [claims], of the kind that [route] takes. A change of this phone's own key is refused.
 */
internal fun decoded(
    route: TicketRoute,
    claims: TicketClaims,
): DecodedRequest {
    val kid = claims.kid
    val request =
        try {
            decodeRequest(claims.nonce, claims.nowSeconds)
        } catch (refused: RequestRefused) {
            throw IllegalStateException("The app refuses this request: ${refused.message}", refused)
        }
    val fits = if (route == TicketRoute.Request) request is SudoRequest else request is DeviceChange
    check(fits) { "The hub sent a request of another kind" }
    check(!(request is DeviceChange && request.device.kid == kid)) { "This phone cannot approve its own change" }
    return request
}
