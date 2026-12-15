package io.github.kbirger.clauderc.platform

/** The OIDC settings of the hub, from `GET /cli/config`. */
data class LoginSettings(
    val issuer: String,
    val clientId: String,
    val roleScope: String?,
)

/** The tokens of a login. */
data class LoginTokens(
    val idToken: String,
    val refreshToken: String?,
)

/** The OIDC login in the system browser (a Custom Tab), with PKCE and the app's private-use redirect. */
interface LoginBrowser {
    suspend fun login(settings: LoginSettings): LoginTokens

    suspend fun refresh(
        settings: LoginSettings,
        refreshToken: String,
    ): LoginTokens
}

/** The scopes of the CLI's login. The hub can name one more scope that carries the role claim. */
const val LOGIN_SCOPE = "openid email profile offline_access"

/** The app's private-use redirect (RFC 8252), which `authentik setup` adds to the CLI provider. */
const val APP_REDIRECT = "io.github.kbirger.clauderc:/oauth"

/** The scope of a login with these settings. */
fun LoginSettings.scope(): String = listOfNotNull(LOGIN_SCOPE, roleScope).joinToString(" ")
