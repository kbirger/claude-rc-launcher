package io.github.kbirger.clauderc.settings

import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.platform.LoginSettings
import io.github.kbirger.clauderc.platform.SecureStore

/** The hub that the app is set up with, and how it logs in there. */
data class HubSettings(
    val hub: String,
    val login: HubLogin,
)

private const val HUB = "hub"
private const val ISSUER = "issuer"
private const val CLIENT_ID = "clientId"
private const val ROLE_SCOPE = "roleScope"

/** Keeps the hub settings in [store], so that the push service and Deny can reach the hub with the screens closed. */
class HubSettingsStore(
    private val store: SecureStore,
) {
    suspend fun save(settings: HubSettings) {
        clear()
        store.write(HUB, settings.hub)
        val login = settings.login as? HubLogin.Oidc ?: return
        store.write(ISSUER, login.settings.issuer)
        store.write(CLIENT_ID, login.settings.clientId)
        login.settings.roleScope?.let { store.write(ROLE_SCOPE, it) }
    }

    /** Null before the app was set up with a hub. */
    suspend fun load(): HubSettings? {
        val hub = store.read(HUB) ?: return null
        val issuer = store.read(ISSUER)
        val clientId = store.read(CLIENT_ID)
        val login =
            if (issuer != null && clientId != null) {
                HubLogin.Oidc(LoginSettings(issuer, clientId, store.read(ROLE_SCOPE)))
            } else {
                HubLogin.TrustedNetwork
            }
        return HubSettings(hub, login)
    }

    suspend fun clear() {
        for (name in listOf(HUB, ISSUER, CLIENT_ID, ROLE_SCOPE)) {
            store.delete(name)
        }
    }
}
