package io.github.kbirger.clauderc.auth

import android.content.Context
import android.content.Intent
import android.net.Uri
import io.github.kbirger.clauderc.platform.APP_REDIRECT
import io.github.kbirger.clauderc.platform.LoginBrowser
import io.github.kbirger.clauderc.platform.LoginSettings
import io.github.kbirger.clauderc.platform.LoginTokens
import io.github.kbirger.clauderc.platform.scope
import kotlinx.coroutines.suspendCancellableCoroutine
import net.openid.appauth.AuthorizationException
import net.openid.appauth.AuthorizationRequest
import net.openid.appauth.AuthorizationResponse
import net.openid.appauth.AuthorizationService
import net.openid.appauth.AuthorizationServiceConfiguration
import net.openid.appauth.GrantTypeValues
import net.openid.appauth.ResponseTypeValues
import net.openid.appauth.TokenRequest
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** The owner closed the login tab. */
class LoginCancelled : IllegalStateException("The login was closed")

/** The identity provider or AppAuth refused the login. The message names the error, so the owner can report it. */
class LoginFailed(
    error: AuthorizationException,
) : IllegalStateException("The login failed: ${describe(error)}", error)

private fun describe(error: AuthorizationException): String =
    listOfNotNull(error.error, error.errorDescription ?: error.cause?.message)
        .joinToString(": ")
        .ifEmpty { "AppAuth error ${error.type}/${error.code}" }

/** AppAuth's error as one of the app's: a closed tab, a network failure, or a refused login. */
private fun appError(error: AuthorizationException): Exception =
    when (error) {
        AuthorizationException.GeneralErrors.USER_CANCELED_AUTH_FLOW,
        AuthorizationException.GeneralErrors.PROGRAM_CANCELED_AUTH_FLOW,
        -> LoginCancelled()
        AuthorizationException.GeneralErrors.NETWORK_ERROR,
        AuthorizationException.GeneralErrors.SERVER_ERROR,
        -> IOException(describe(error), error)
        else -> LoginFailed(error)
    }

/**
 * The login of the CLI's public OIDC client in a Custom Tab, through AppAuth: PKCE (AppAuth's default) and the app's
 * private-use redirect. [launch] starts the AppAuth intent from the activity and gives back the result's data, or null
 * when the owner closed the tab.
 */
class AppAuthLoginBrowser(
    context: Context,
    private val launch: suspend (Intent) -> Intent?,
) : LoginBrowser {
    private val service = AuthorizationService(context)

    override suspend fun login(settings: LoginSettings): LoginTokens {
        val request =
            AuthorizationRequest
                .Builder(discover(settings.issuer), settings.clientId, ResponseTypeValues.CODE, Uri.parse(APP_REDIRECT))
                .setScope(settings.scope())
                .build()
        val result = launch(service.getAuthorizationRequestIntent(request)) ?: throw LoginCancelled()
        val response =
            AuthorizationResponse.fromIntent(result)
                ?: throw AuthorizationException.fromIntent(result)?.let(::appError) ?: LoginCancelled()
        return try {
            exchange(response.createTokenExchangeRequest())
        } catch (error: AuthorizationException) {
            throw appError(error)
        }
    }

    override suspend fun refresh(
        settings: LoginSettings,
        refreshToken: String,
    ): LoginTokens {
        val request =
            TokenRequest
                .Builder(discover(settings.issuer), settings.clientId)
                .setGrantType(GrantTypeValues.REFRESH_TOKEN)
                .setRefreshToken(refreshToken)
                .setScope(settings.scope())
                .build()
        return try {
            exchange(request)
        } catch (error: AuthorizationException) {
            throw if (error == AuthorizationException.TokenRequestErrors.INVALID_GRANT) {
                RefreshRefused(error.errorDescription ?: "The login expired", error)
            } else {
                appError(error)
            }
        }
    }

    private suspend fun discover(issuer: String): AuthorizationServiceConfiguration =
        suspendCancellableCoroutine { continuation ->
            AuthorizationServiceConfiguration.fetchFromIssuer(Uri.parse(issuer)) { config, error ->
                if (config !=
                    null
                ) {
                    continuation.resume(config)
                } else {
                    continuation.resumeWithException(error?.let(::appError) ?: LoginCancelled())
                }
            }
        }

    private suspend fun exchange(request: TokenRequest): LoginTokens =
        suspendCancellableCoroutine { continuation ->
            service.performTokenRequest(request) { response, error ->
                val idToken = response?.idToken
                if (idToken != null) {
                    continuation.resume(LoginTokens(idToken = idToken, refreshToken = response.refreshToken))
                } else {
                    continuation.resumeWithException(
                        error ?: IllegalStateException("The identity provider sent no ID token"),
                    )
                }
            }
        }
}
