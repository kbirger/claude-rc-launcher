package io.github.kbirger.clauderc.auth

import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.platform.LoginBrowser
import io.github.kbirger.clauderc.platform.SecureStore
import io.github.kbirger.clauderc.platform.SessionKey
import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.isSuccess
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The login is gone: the hub refused the renewal, or a trusted-network hub now asks for a login. */
class LoginNeeded(
    cause: Throwable? = null,
) : IllegalStateException("Log in again", cause)

/** The hub did not answer a renewal with a session. The login stays: the next call tries again. */
class RenewFailed(
    reason: String,
) : IllegalStateException(reason)

/** The platform parts of a session. */
class SessionTools(
    val browser: LoginBrowser,
    val store: SecureStore,
    val key: SessionKey,
    val engine: HttpClientEngine,
    val nowMs: () -> Long,
)

private const val GRANT = "appGrant"
private const val MS_PER_SECOND = 1000L

/**
 * The login of the app with one hub (spec 2026-12-16, decision 2). It keeps the hub session and the refresh token in
 * the store, signs a proof for each call with the session key, and renews through the hub one call at a time. A hub in
 * trusted-network mode has no login: the hub checks the phone's address, so the app sends nothing.
 */
class Session(
    val hub: String,
    private val login: HubLogin,
    private val tools: SessionTools,
) {
    private val http = hubHttp(tools.engine)

    // Calls that get a 401 at once share one renewal: the later ones see that the session changed and do not renew.
    // One renewal at a time also matters to the identity provider, which may revoke a login whose refresh token
    // comes back twice.
    private val renewing = Mutex()

    /** Logs in through the hub in a browser tab and keeps the grant. Nothing to do in trusted-network mode. */
    suspend fun logIn() {
        if (login == HubLogin.Hub) {
            save(HubLoginFlow(hub, tools.browser, tools.key, http).logIn(tools.nowMs))
        }
    }

    /** The session value that the next call sends, or null in trusted-network mode. */
    suspend fun current(): String? =
        when (login) {
            HubLogin.TrustedNetwork -> null
            HubLogin.Hub -> grant()?.session?.value ?: throw LoginNeeded()
        }

    /** The headers of one call: the session as a bearer and the proof of [method] and [url]. */
    suspend fun headers(
        method: String,
        url: String,
    ): Map<String, String> {
        val value = current() ?: return emptyMap()
        return mapOf(
            HttpHeaders.Authorization to "Bearer $value",
            APP_PROOF_HEADER to appProof(tools.key, ProofTarget(method, url), tools.nowMs() / MS_PER_SECOND),
        )
    }

    /**
     * The session for the web view's cookie, renewed first when it ends within [minLeftMs]. Null in trusted-network
     * mode. Throws [LoginNeeded] when the hub refuses the renewal.
     */
    suspend fun freshSession(minLeftMs: Long): HubSession? {
        if (login == HubLogin.TrustedNetwork) {
            return null
        }
        val session = grant()?.session ?: throw LoginNeeded()
        if (session.expiresAtMs - tools.nowMs() < minLeftMs) {
            renew(session.value)
        }
        return grant()?.session ?: throw LoginNeeded()
    }

    /** Renews the session after the hub refused [refused]. Throws [LoginNeeded] when the login is gone. */
    suspend fun renew(refused: String?) {
        if (login != HubLogin.Hub || refused == null) {
            throw LoginNeeded()
        }
        renewing.withLock {
            // A closing screen cancels its calls. A started renewal still ends, because the provider may have replaced
            // the refresh token already, and the app must save the new one.
            withContext(NonCancellable) {
                val grant = grant() ?: throw LoginNeeded()
                if (grant.session.value == refused) {
                    save(renewed(grant))
                }
            }
        }
    }

    /** Drops the login on this phone. The session key goes too, so the old session is useless. */
    suspend fun logOut() {
        tools.store.delete(GRANT)
        tools.key.remove()
    }

    private suspend fun renewed(grant: AppGrant): AppGrant {
        val url = "$hub/auth/app/renew"
        val body = buildJsonObject { put("refreshToken", grant.refreshToken) }
        val headers =
            mapOf(
                HttpHeaders.Authorization to "Bearer ${grant.session.value}",
                APP_PROOF_HEADER to appProof(tools.key, ProofTarget("POST", url), tools.nowMs() / MS_PER_SECOND),
            )
        val response = http.postJson(url, body, headers)
        val text = response.bodyAsText()
        checkRenewal(response.status, text)
        return parseAppGrant(text, tools.nowMs()) ?: throw RenewFailed("The hub's renewal is not a login")
    }

    private suspend fun checkRenewal(
        status: HttpStatusCode,
        text: String,
    ) {
        if (status == HttpStatusCode.Unauthorized) {
            // The identity provider refused the refresh token, or the answer of the last renewal was lost on the way.
            tools.store.delete(GRANT)
            throw LoginNeeded(RenewFailed(errorOf(text) ?: "The hub refused the renewal"))
        }
        if (!status.isSuccess()) {
            throw RenewFailed(errorOf(text) ?: "The hub answered ${status.value} to the renewal")
        }
    }

    private suspend fun grant(): AppGrant? = tools.store.read(GRANT)?.let(::storedGrant)

    private suspend fun save(grant: AppGrant) {
        tools.store.write(GRANT, grant.toStored())
    }
}
