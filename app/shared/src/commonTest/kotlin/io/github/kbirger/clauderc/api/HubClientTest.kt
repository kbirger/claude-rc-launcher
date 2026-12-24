package io.github.kbirger.clauderc.api

import io.github.kbirger.clauderc.auth.LoginNeeded
import io.github.kbirger.clauderc.auth.MemoryStore
import io.github.kbirger.clauderc.auth.RenewFailed
import io.github.kbirger.clauderc.auth.TEST_HUB
import io.github.kbirger.clauderc.auth.TestTools
import io.github.kbirger.clauderc.auth.storedGrantOf
import io.github.kbirger.clauderc.auth.testSession
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockRequestHandleScope
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.HttpResponseData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

private val JSON_HEADERS = headersOf(HttpHeaders.ContentType, "application/json")
private const val RENEW = "/auth/app/renew"
private const val NEW_GRANT =
    """{"cookie":{"name":"session","value":"new","secure":true,"maxAge":43200},"refreshToken":"refresh-2"}"""

private fun MockRequestHandleScope.json(
    text: String,
    status: HttpStatusCode = HttpStatusCode.OK,
): HttpResponseData = respond(text, status, JSON_HEADERS)

private class Hub(
    login: HubLogin = HubLogin.Hub,
    val store: MemoryStore = MemoryStore("appGrant" to storedGrantOf("old")),
    renewal: suspend MockRequestHandleScope.() -> HttpResponseData = { json(NEW_GRANT) },
    answer: MockRequestHandleScope.(HttpRequestData) -> HttpResponseData,
) {
    val seen = mutableListOf<HttpRequestData>()
    val renewals get() = seen.count { it.url.encodedPath == RENEW }
    val engine =
        MockEngine { request ->
            seen += request
            if (request.url.encodedPath == RENEW) renewal() else answer(request)
        }
    val client = HubClient(testSession(engine, login, TestTools(store)), engine)
}

private fun bearerIs(
    request: HttpRequestData,
    value: String,
) = request.headers[HttpHeaders.Authorization] == "Bearer $value"

class HubClientTest {
    @Test
    fun aCallSendsTheSessionAProofAndNoOrigin() =
        runTest {
            val hub = Hub { json("""{"ok":true}""") }
            hub.client.get("/ssh/unlock")
            val request = hub.seen.single()
            assertEquals("$TEST_HUB/cli/api/ssh/unlock", request.url.toString())
            assertEquals("Bearer old", request.headers[HttpHeaders.Authorization])
            assertNotNull(request.headers["App-Proof"])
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
    fun a401RenewsThroughTheHubOnceAndSendsTheCallAgain() =
        runTest {
            val hub =
                Hub { request ->
                    if (bearerIs(request, "new")) json("{}") else json("{}", HttpStatusCode.Unauthorized)
                }
            hub.client.get("/ssh/unlock")
            assertEquals(1, hub.renewals)
            val renewal = hub.seen.single { it.url.encodedPath == RENEW }
            assertTrue(bearerIs(renewal, "old"), "the renewal carries the last session")
            assertNotNull(renewal.headers["App-Proof"])
            assertEquals("""{"refreshToken":"refresh-1"}""", (renewal.body as TextContent).text)
            assertEquals(
                listOf("old", "old", "new"),
                hub.seen.map {
                    it.headers[HttpHeaders.Authorization]?.removePrefix("Bearer ")
                },
            )
            assertTrue(
                hub.store.values
                    .getValue("appGrant")
                    .contains("refresh-2"),
            )
        }

    @Test
    fun callsThatGet401DuringARenewalWaitForIt() =
        runTest {
            val hub =
                Hub { request ->
                    if (bearerIs(request, "new")) json("{}") else json("{}", HttpStatusCode.Unauthorized)
                }
            listOf(async { hub.client.get("/a") }, async { hub.client.get("/b") }).awaitAll()
            assertEquals(1, hub.renewals)
        }

    @Test
    fun aSecond401MeansLogInAgain() =
        runTest {
            val hub = Hub { json("{}", HttpStatusCode.Unauthorized) }
            assertFailsWith<LoginNeeded> { hub.client.get("/ssh/unlock") }
            assertEquals(1, hub.renewals)
        }

    @Test
    fun aRefusedRenewalDropsTheLogin() =
        runTest {
            val hub =
                Hub(renewal = {
                    json("""{"error":"invalid_grant"}""", HttpStatusCode.Unauthorized)
                }) { json("{}", HttpStatusCode.Unauthorized) }
            assertFailsWith<LoginNeeded> { hub.client.get("/ssh/unlock") }
            assertEquals(emptyMap(), hub.store.values)
        }

    @Test
    fun aRenewalThatTheProviderDoesNotAnswerKeepsTheLogin() =
        runTest {
            val hub =
                Hub(renewal = {
                    json("""{"error":"identity provider unavailable"}""", HttpStatusCode.BadGateway)
                }) { json("{}", HttpStatusCode.Unauthorized) }
            assertFailsWith<RenewFailed> { hub.client.get("/ssh/unlock") }
            assertEquals(storedGrantOf("old"), hub.store.values["appGrant"])
        }

    @Test
    fun aCallThatIsCancelledDuringARenewalStillSavesTheNewLogin() =
        runTest {
            val started = CompletableDeferred<Unit>()
            val answer = CompletableDeferred<Unit>()
            val hub =
                Hub(renewal = {
                    started.complete(Unit)
                    answer.await()
                    json(NEW_GRANT)
                }) { json("{}", HttpStatusCode.Unauthorized) }
            val call = launch { hub.client.get("/ssh/unlock") }
            started.await()
            call.cancel()
            answer.complete(Unit)
            call.join()
            assertTrue(
                hub.store.values
                    .getValue("appGrant")
                    .contains("refresh-2"),
            )
        }

    @Test
    fun noStoredLoginMeansLogInAgain() =
        runTest {
            val hub = Hub(store = MemoryStore()) { json("{}") }
            assertFailsWith<LoginNeeded> { hub.client.get("/ssh/unlock") }
            assertEquals(0, hub.seen.size)
        }

    @Test
    fun aTrustedNetworkHubGetsNoSession() =
        runTest {
            val hub = Hub(login = HubLogin.TrustedNetwork, store = MemoryStore()) { json("{}") }
            hub.client.get("/ssh/unlock")
            assertNull(hub.seen.single().headers[HttpHeaders.Authorization])
            assertNull(hub.seen.single().headers["App-Proof"])
        }

    @Test
    fun aTrustedNetworkHubThatAnswers401NeedsALogin() =
        runTest {
            val hub =
                Hub(login = HubLogin.TrustedNetwork, store = MemoryStore()) { json("{}", HttpStatusCode.Unauthorized) }
            assertFailsWith<LoginNeeded> { hub.client.get("/ssh/unlock") }
            assertEquals(0, hub.renewals)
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
