package io.github.kbirger.clauderc.auth

import io.github.kbirger.clauderc.crypto.secureRandomBytes
import io.github.kbirger.clauderc.platform.SessionKey
import io.github.kbirger.clauderc.request.jsonObject
import io.github.kbirger.clauderc.request.jsonString
import kotlin.io.encoding.Base64

/** The header that carries the proof of each call. */
const val APP_PROOF_HEADER = "App-Proof"

private const val PROOF_TYPE = "app-proof+jwt"
private const val JTI_BYTES = 16
private val URL_BASE64 = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

/** The call that a proof is for: its method and its full address. */
data class ProofTarget(
    val method: String,
    val url: String,
)

/**
 * The proof of one call (spec 2026-12-16, decision 2): an ES256 JWT with the session key's public half in its header,
 * and the method, the address without its query, the time and a random id. The hub accepts each proof once, for 30
 * seconds.
 */
suspend fun appProof(
    key: SessionKey,
    call: ProofTarget,
    nowSeconds: Long,
): String {
    val header =
        jsonObject(
            "alg" to jsonString("ES256"),
            "typ" to jsonString(PROOF_TYPE),
            "jwk" to key.publicKey().canonical(),
        )
    val claims =
        jsonObject(
            "htm" to jsonString(call.method),
            "htu" to jsonString(call.url.substringBefore('?')),
            "iat" to nowSeconds.toString(),
            "jti" to jsonString(URL_BASE64.encode(secureRandomBytes(JTI_BYTES))),
        )
    val signingInput = encode(header) + "." + encode(claims)
    return signingInput + "." + URL_BASE64.encode(key.sign(signingInput.encodeToByteArray()))
}

private fun encode(json: String): String = URL_BASE64.encode(json.encodeToByteArray())
