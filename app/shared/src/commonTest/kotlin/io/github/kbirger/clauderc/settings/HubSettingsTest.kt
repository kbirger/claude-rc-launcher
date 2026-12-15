package io.github.kbirger.clauderc.settings

import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.platform.LoginSettings
import io.github.kbirger.clauderc.platform.SecureStore
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

private class MapStore : SecureStore {
    val values = mutableMapOf<String, String>()

    override suspend fun read(name: String): String? = values[name]

    override suspend fun write(
        name: String,
        value: String,
    ) {
        values[name] = value
    }

    override suspend fun delete(name: String) {
        values.remove(name)
    }
}

class HubSettingsTest {
    @Test
    fun anOidcHubComesBackAsItWasSaved() =
        runTest {
            val settings = HubSettingsStore(MapStore())
            val oidc = HubSettings("https://rc.example.com", HubLogin.Oidc(LoginSettings("https://id", "cli", "rc")))
            assertNull(settings.load())
            settings.save(oidc)
            assertEquals(oidc, settings.load())
        }

    @Test
    fun aTrustedNetworkHubDropsTheOldLogin() =
        runTest {
            val store = MapStore()
            val settings = HubSettingsStore(store)
            settings.save(HubSettings("https://a", HubLogin.Oidc(LoginSettings("https://id", "cli", null))))
            settings.save(HubSettings("http://192.168.1.5", HubLogin.TrustedNetwork))
            assertEquals(HubSettings("http://192.168.1.5", HubLogin.TrustedNetwork), settings.load())
            assertEquals(setOf("hub"), store.values.keys)
        }
}
