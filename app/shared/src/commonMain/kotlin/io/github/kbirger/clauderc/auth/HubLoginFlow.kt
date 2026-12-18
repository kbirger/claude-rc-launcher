package io.github.kbirger.clauderc.auth

import io.github.kbirger.clauderc.crypto.secureRandomBytes
import io.github.kbirger.clauderc.crypto.sha256
import io.github.kbirger.clauderc.platform.LoginBrowser
import io.github.kbirger.clauderc.platform.SessionKey
import io.ktor.client.HttpClient
import io.ktor.client.statement.bodyAsText
import io.ktor.http.isSuccess
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.io.encoding.Base64

/** The hub refused the login, or its answer was not a login. The message says why. */
class LoginFailed(
    reason: String,
) : IllegalStateException("The login failed: $reason")

private const val VERIFIER_BYTES = 32
private val URL_BASE64 = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

/** The path of the app link that ends a login, `io.github.kbirger.clauderc:/login?ticket=...`. */
const val LOGIN_LINK_PATH = "/login"

/**
 * The app's login through the hub (spec 2026-12-16, decision 1). The hub runs its own login in a browser tab, and
 * sends the tab back to the app with a sealed ticket that only this login's secret opens. The app then trades the
 * ticket, the secret and the public half of its session key for its hub session and the refresh token.
 */
class HubLoginFlow(
    private val hub: String,
    private val browser: LoginBrowser,
    private val key: SessionKey,
    private val http: HttpClient,
) {
    suspend fun logIn(nowMs: () -> Long): AppGrant {
        val verifier = URL_BASE64.encode(secureRandomBytes(VERIFIER_BYTES))
        val challenge = URL_BASE64.encode(sha256(verifier.encodeToByteArray()))
        val link = browser.open("$hub/auth/app/start?challenge=$challenge")
        val ticket =
            link.query["ticket"]?.takeIf { link.path == LOGIN_LINK_PATH } ?: throw LoginFailed("the hub sent no ticket")
        return redeem(ticket, verifier, nowMs)
    }

    /** Trades the ticket, this login's secret and the session key's public half for the grant. */
    private suspend fun redeem(
        ticket: String,
        verifier: String,
        nowMs: () -> Long,
    ): AppGrant {
        val body =
            buildJsonObject {
                put("ticket", ticket)
                put("verifier", verifier)
                put("key", Json.parseToJsonElement(key.publicKey().canonical()))
            }
        val response = http.postJson("$hub/auth/app/redeem", body, emptyMap())
        val text = response.bodyAsText()
        if (!response.status.isSuccess()) {
            throw LoginFailed(errorOf(text) ?: "the hub answered ${response.status.value}")
        }
        return parseAppGrant(text, nowMs()) ?: throw LoginFailed("the hub's answer is not a login")
    }
}
