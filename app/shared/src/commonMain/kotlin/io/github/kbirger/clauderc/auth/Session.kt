package io.github.kbirger.clauderc.auth

import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.platform.LoginBrowser
import io.github.kbirger.clauderc.platform.LoginTokens
import io.github.kbirger.clauderc.platform.SecureStore
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** The login is gone: the refresh token was refused, or a trusted-network hub now asks for a login. */
class LoginNeeded(
    cause: Throwable? = null,
) : IllegalStateException("Log in again", cause)

private const val ID_TOKEN = "idToken"
private const val REFRESH_TOKEN = "refreshToken"

/**
 * The login of the app with one hub. It keeps the tokens in [store], renews them through [browser] when the hub answers
 * 401, and gives the `authorization` header of each call. A hub in trusted-network mode has no login: the hub checks
 * the phone's address, so the app sends no token.
 */
class Session(
    val hub: String,
    private val login: HubLogin,
    private val browser: LoginBrowser,
    private val store: SecureStore,
) {
    // Two calls that get a 401 at once share one refresh: the second sees that the token changed and does not refresh.
    private val refreshing = Mutex()

    /** Logs in through the browser and keeps the tokens. Nothing to do in trusted-network mode. */
    suspend fun logIn() {
        if (login is HubLogin.Oidc) {
            save(browser.login(login.settings))
        }
    }

    /** The ID token for the `authorization` header, or null in trusted-network mode. */
    suspend fun idToken(): String? =
        when (login) {
            HubLogin.TrustedNetwork -> null
            is HubLogin.Oidc -> store.read(ID_TOKEN) ?: throw LoginNeeded()
        }

    /** Renews the tokens after the hub refused [refused]. Throws [LoginNeeded] when that is not possible. */
    suspend fun renew(refused: String?) {
        if (login !is HubLogin.Oidc || refused == null) {
            throw LoginNeeded()
        }
        refreshing.withLock {
            if (store.read(ID_TOKEN) != refused) {
                return
            }
            val refreshToken = store.read(REFRESH_TOKEN) ?: throw LoginNeeded()
            save(renewed(login, refreshToken))
        }
    }

    suspend fun logOut() {
        store.delete(ID_TOKEN)
        store.delete(REFRESH_TOKEN)
    }

    private suspend fun renewed(
        oidc: HubLogin.Oidc,
        refreshToken: String,
    ): LoginTokens =
        try {
            browser.refresh(oidc.settings, refreshToken)
        } catch (refused: RefreshRefused) {
            logOut()
            throw LoginNeeded(refused)
        }

    private suspend fun save(tokens: LoginTokens) {
        store.write(ID_TOKEN, tokens.idToken)
        tokens.refreshToken?.let { store.write(REFRESH_TOKEN, it) }
    }
}

/** The identity provider refused the refresh token (`invalid_grant`). Any other failure keeps its own error. */
class RefreshRefused(
    reason: String,
    cause: Throwable? = null,
) : IllegalStateException(reason, cause)
