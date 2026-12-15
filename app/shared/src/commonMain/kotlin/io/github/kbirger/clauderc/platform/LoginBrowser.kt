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
