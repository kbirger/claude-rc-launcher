package io.github.kbirger.clauderc.api

import io.github.kbirger.clauderc.auth.LoginNeeded
import io.github.kbirger.clauderc.auth.RefreshRefused
import io.github.kbirger.clauderc.auth.Session
import io.github.kbirger.clauderc.platform.LoginBrowser
import io.github.kbirger.clauderc.platform.LoginSettings
import io.github.kbirger.clauderc.platform.LoginTokens
import io.github.kbirger.clauderc.platform.SecureStore
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockRequestHandleScope
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.HttpResponseData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

private const val HUB = "https://rc.example.com"
private val OIDC = HubLogin.Oidc(LoginSettings("https://id.example.com", "cli", null))

private class MemoryStore(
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

private class FakeBrowser(
    private val refreshed: () -> LoginTokens,
) : LoginBrowser {
    var refreshes = 0

    override suspend fun login(settings: LoginSettings): LoginTokens = LoginTokens("fresh", "refresh-2")

    override suspend fun refresh(
        settings: LoginSettings,
        refreshToken: String,
    ): LoginTokens {
        refreshes++
        return refreshed()
    }
}

private val JSON_HEADERS = headersOf(HttpHeaders.ContentType, "application/json")

private fun MockRequestHandleScope.json(
    text: String,
    status: HttpStatusCode = HttpStatusCode.OK,
): HttpResponseData = respond(text, status, JSON_HEADERS)

private class Hub(
    login: HubLogin = OIDC,
    val store: MemoryStore = MemoryStore("idToken" to "old", "refreshToken" to "refresh-1"),
    refreshed: () -> LoginTokens = { LoginTokens("new", null) },
    answer: MockRequestHandleScope.(HttpRequestData) -> HttpResponseData,
) {
    val seen = mutableListOf<HttpRequestData>()
    val browser = FakeBrowser(refreshed)
    val client =
        HubClient(
            Session(HUB, login, browser, store),
            MockEngine { request ->
                seen += request
                answer(request)
            },
        )
}

class HubClientTest {
    @Test
    fun aCallSendsTheTokenAndNoOrigin() =
        runTest {
            val hub = Hub { json("""{"ok":true}""") }
            hub.client.get("/ssh/unlock")
            val request = hub.seen.single()
            assertEquals("$HUB/cli/api/ssh/unlock", request.url.toString())
            assertEquals("Bearer old", request.headers[HttpHeaders.Authorization])
            assertNull(request.headers[HttpHeaders.Origin])
        }

    @Test
    fun everyWriteIsJsonDeleteIncluded() =
        runTest {
            val hub = Hub { respond("", HttpStatusCode.NoContent) }
            hub.client.delete("/push/subscribe")
            hub.client.post("/ssh/unlock/slots/pending")
            for (request in hub.seen) {
                assertEquals("application/json", request.body.contentType?.toString(), request.method.value)
            }
            assertEquals(listOf(HttpMethod.Delete, HttpMethod.Post), hub.seen.map { it.method })
        }

    @Test
    fun a401RenewsTheLoginOnceAndSendsTheCallAgain() =
        runTest {
            val hub =
                Hub { request ->
                    if (request.headers[HttpHeaders.Authorization] ==
                        "Bearer new"
                    ) {
                        json("{}")
                    } else {
                        json("{}", HttpStatusCode.Unauthorized)
                    }
                }
            hub.client.get("/ssh/unlock")
            assertEquals(1, hub.browser.refreshes)
            assertEquals(listOf("Bearer old", "Bearer new"), hub.seen.map { it.headers[HttpHeaders.Authorization] })
            assertEquals(
                "refresh-1",
                hub.store.values["refreshToken"],
                "a refresh without a new refresh token keeps the old",
            )
        }

    @Test
    fun aSecond401MeansLogInAgain() =
        runTest {
            val hub = Hub { json("{}", HttpStatusCode.Unauthorized) }
            assertFailsWith<LoginNeeded> { hub.client.get("/ssh/unlock") }
            assertEquals(2, hub.seen.size)
        }

    @Test
    fun aRefusedRefreshTokenLogsOut() =
        runTest {
            val hub =
                Hub(refreshed = { throw RefreshRefused("invalid_grant") }) { json("{}", HttpStatusCode.Unauthorized) }
            assertFailsWith<LoginNeeded> { hub.client.get("/ssh/unlock") }
            assertEquals(emptyMap(), hub.store.values)
        }

    @Test
    fun aTrustedNetworkHubGetsNoToken() =
        runTest {
            val hub = Hub(login = HubLogin.TrustedNetwork, store = MemoryStore()) { json("{}") }
            hub.client.get("/ssh/unlock")
            assertNull(hub.seen.single().headers[HttpHeaders.Authorization])
        }

    @Test
    fun aTrustedNetworkHubThatAnswers401NeedsALogin() =
        runTest {
            val hub =
                Hub(login = HubLogin.TrustedNetwork, store = MemoryStore()) { json("{}", HttpStatusCode.Unauthorized) }
            assertFailsWith<LoginNeeded> { hub.client.get("/ssh/unlock") }
            assertEquals(0, hub.browser.refreshes)
        }

    @Test
    fun anErrorAnswerKeepsTheHubsText() =
        runTest {
            val hub = Hub { json("""{"error":"Move the keys to the vault first"}""", HttpStatusCode.Conflict) }
            val refused = assertFailsWith<HubRefused> { hub.client.post("/ssh/unlock/slots/pending") }
            assertEquals(409, refused.status)
            assertEquals("Move the keys to the vault first", refused.message)
        }
}
