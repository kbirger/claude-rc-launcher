package io.github.kbirger.clauderc.settings

import io.github.kbirger.clauderc.api.HubLogin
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
    fun aHubComesBackAsItWasSaved() =
        runTest {
            val settings = HubSettingsStore(MapStore())
            val oidc = HubSettings("https://rc.example.com", HubLogin.Hub)
            assertNull(settings.load())
            settings.save(oidc)
            assertEquals(oidc, settings.load())
        }

    @Test
    fun aHubSetUpWithTheCliLoginIsSetUpAgainAndSavingDropsTheOldKeys() =
        runTest {
            val store = MapStore()
            store.values += mapOf("hub" to "https://a", "issuer" to "https://id", "clientId" to "cli", "idToken" to "t")
            val settings = HubSettingsStore(store)
            assertNull(settings.load())
            settings.save(HubSettings("http://192.168.1.5", HubLogin.TrustedNetwork))
            assertEquals(HubSettings("http://192.168.1.5", HubLogin.TrustedNetwork), settings.load())
            assertEquals(setOf("hub", "login"), store.values.keys)
        }
}
