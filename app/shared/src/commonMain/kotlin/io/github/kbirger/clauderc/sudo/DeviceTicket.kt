package io.github.kbirger.clauderc.sudo

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.io.encoding.Base64

// The device ticket of phase 3 (spec 2026-12-14, decision 2): a compact ES256 JWS that the node's helper checks
// (elevate/internal/ticket/signer.go). Its header and claims are those of `ticketFor` in
// scripts/dev/sudo-device-sign.ts, the test signer.

/** The issuer and audience that the helper takes for a device ticket. */
const val DEVICE_ISSUER = "claude-rc-device"
const val DEVICE_AUDIENCE = "claude-rc-elevate"

/**
 * The life of a ticket in seconds. The helper allows 600 for a sudo request; a device change lives on its own `exp`.
 */
const val TICKET_LIFE_SECONDS = 300L

private val JWS_BASE64 = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

/** What a ticket says: the device [kid], the approver [sub], and the request [nonce] as the hub gave it. */
data class TicketClaims(
    val kid: String,
    val sub: String,
    val nonce: String,
    val nowSeconds: Long,
)

/** The header and claims of the ticket in base64url, joined by a dot: the bytes that the device signs. */
fun ticketSigningInput(claims: TicketClaims): String {
    val header =
        buildJsonObject {
            put("alg", "ES256")
            put("kid", claims.kid)
        }
    val body =
        buildJsonObject {
            put("iss", DEVICE_ISSUER)
            put("aud", DEVICE_AUDIENCE)
            put("sub", claims.sub)
            put("nonce", claims.nonce)
            put("iat", claims.nowSeconds)
            put("exp", claims.nowSeconds + TICKET_LIFE_SECONDS)
        }
    return "${encode(header.toString())}.${encode(body.toString())}"
}

/** The compact JWS: [signingInput] and the 64-byte `r || s` [signature]. */
fun ticketOf(
    signingInput: String,
    signature: ByteArray,
): String = "$signingInput.${JWS_BASE64.encode(signature)}"

private fun encode(text: String): String = JWS_BASE64.encode(text.encodeToByteArray())
