package io.github.kbirger.clauderc.settings

import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.platform.SecureStore

/** The hub that the app is set up with, and how it logs in there. */
data class HubSettings(
    val hub: String,
    val login: HubLogin,
)

private const val HUB = "hub"
private const val LOGIN = "login"

// The keys of the CLI client's login, before the app logged in through the hub. `clear` drops them.
private val OLD_KEYS = listOf("issuer", "clientId", "roleScope", "idToken", "refreshToken")

/** Keeps the hub settings in [store], so that the push service and Deny can reach the hub with the screens closed. */
class HubSettingsStore(
    private val store: SecureStore,
) {
    suspend fun save(settings: HubSettings) {
        clear()
        store.write(HUB, settings.hub)
        store.write(LOGIN, settings.login.name)
    }

    /** Null before the app was set up with a hub, and for a hub that was set up with the CLI client's login. */
    suspend fun load(): HubSettings? {
        val hub = store.read(HUB)
        val login = HubLogin.entries.firstOrNull { it.name == store.read(LOGIN) }
        return if (hub == null || login == null) null else HubSettings(hub, login)
    }

    suspend fun clear() {
        for (name in listOf(HUB, LOGIN) + OLD_KEYS) {
            store.delete(name)
        }
    }
}
