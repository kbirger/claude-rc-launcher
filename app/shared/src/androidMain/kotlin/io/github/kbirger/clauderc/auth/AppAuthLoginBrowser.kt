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
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** The owner closed the login tab. */
class LoginCancelled : IllegalStateException("The login was closed")

/**
 * AppAuth's error, as an [IllegalStateException] that the screens show. AppAuth's own [AuthorizationException] is a
 * checked exception that no screen catches, so one reaching a screen closed the app.
 */
class LoginFailed(
    cause: AuthorizationException,
) : IllegalStateException("The login failed: ${cause.reason()}", cause)

private fun AuthorizationException.reason(): String =
    listOfNotNull(error, errorDescription).joinToString(": ").ifEmpty { message ?: "AppAuth error $type/$code" }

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
                ?: throw AuthorizationException.fromIntent(result)?.let(::LoginFailed) ?: LoginCancelled()
        return exchange(response.createTokenExchangeRequest())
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
        } catch (failed: LoginFailed) {
            val error = failed.cause as AuthorizationException
            if (error == AuthorizationException.TokenRequestErrors.INVALID_GRANT) {
                throw RefreshRefused(error.errorDescription ?: "The login expired", error)
            }
            throw failed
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
                    continuation.resumeWithException(error?.let(::LoginFailed) ?: LoginCancelled())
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
                        error?.let(::LoginFailed) ?: IllegalStateException("The identity provider sent no ID token"),
                    )
                }
            }
        }
}
