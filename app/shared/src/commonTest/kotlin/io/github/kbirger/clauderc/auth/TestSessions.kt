package io.github.kbirger.clauderc.auth

import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.device.DeviceKey
import io.github.kbirger.clauderc.platform.AppLink
import io.github.kbirger.clauderc.platform.LoginBrowser
import io.github.kbirger.clauderc.platform.SecureStore
import io.github.kbirger.clauderc.platform.SessionKey
import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.engine.mock.MockEngine

/** A store in memory. */
internal class MemoryStore(
    vararg entries: Pair<String, String>,
) : SecureStore {
    val values = mutableMapOf(*entries)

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

/** A browser that answers each page with [answer], and records the addresses it opened. */
internal class FakeBrowser(
    private val answer: (String) -> AppLink = { error("no browser in this test") },
) : LoginBrowser {
    val opened = mutableListOf<String>()

    override suspend fun open(url: String): AppLink {
        opened += url
        return answer(url)
    }
}

/** A session key with a fixed public half and a signature of zeros: the hub in these tests does not check it. */
internal class FakeSessionKey : SessionKey {
    var removed = false

    override suspend fun publicKey(): DeviceKey = DeviceKey("P-256", "EC", "xx", "yy")

    override suspend fun sign(bytes: ByteArray): ByteArray = ByteArray(SIGNATURE_BYTES)

    override suspend fun remove() {
        removed = true
    }

    private companion object {
        const val SIGNATURE_BYTES = 64
    }
}

internal const val TEST_HUB = "https://rc.example.com"

/** A grant as the store keeps it, with session [value] that ends at [expiresAtMs]. */
internal fun storedGrantOf(
    value: String,
    refreshToken: String = "refresh-1",
    expiresAtMs: Long = Long.MAX_VALUE,
): String = AppGrant(HubSession("session", value, true, expiresAtMs), refreshToken).toStored()

/** The store, the browser and the clock of a test session. */
internal class TestTools(
    val store: SecureStore = MemoryStore(),
    val browser: LoginBrowser = FakeBrowser(),
    val nowMs: () -> Long = { 0L },
)

/** A session of [login] with the fakes above. */
internal fun testSession(
    engine: HttpClientEngine,
    login: HubLogin = HubLogin.Hub,
    tools: TestTools = TestTools(),
): Session = Session(TEST_HUB, login, SessionTools(tools.browser, tools.store, FakeSessionKey(), engine, tools.nowMs))

/** An engine for a session that makes no call of its own. */
internal val UNUSED_ENGINE: HttpClientEngine
    get() = MockEngine { error("this session makes no call") }
