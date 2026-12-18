package io.github.kbirger.clauderc.auth

import io.github.kbirger.clauderc.crypto.sha256
import io.github.kbirger.clauderc.platform.AppLink
import io.github.kbirger.clauderc.platform.LoginCancelled
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.Url
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.io.encoding.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val GRANT = """{"cookie":{"name":"session","value":"s1","secure":true,"maxAge":60},"refreshToken":"r1"}"""
private val URL_BASE64 = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

private class LoginHub(
    private val status: HttpStatusCode = HttpStatusCode.OK,
    private val body: String = GRANT,
) {
    val seen = mutableListOf<HttpRequestData>()
    val engine =
        MockEngine { request ->
            seen += request
            respond(body, status, headersOf(HttpHeaders.ContentType, "application/json"))
        }
}

class HubLoginFlowTest {
    @Test
    fun theLoginOpensTheHubsStartWithAChallengeAndRedeemsTheTicketWithItsVerifier() =
        runTest {
            val hub = LoginHub()
            val store = MemoryStore()
            val browser = FakeBrowser { AppLink(LOGIN_LINK_PATH, mapOf("ticket" to "T1")) }
            testSession(hub.engine, tools = TestTools(store, browser) { 1_000L }).logIn()

            val start = Url(browser.opened.single())
            assertEquals("$TEST_HUB/auth/app/start", start.toString().substringBefore('?'))
            val challenge = start.parameters["challenge"]!!
            assertEquals(43, challenge.length)

            val redeem = hub.seen.single()
            assertEquals("$TEST_HUB/auth/app/redeem", redeem.url.toString())
            assertNull(redeem.headers[HttpHeaders.Origin])
            val body = Json.parseToJsonElement((redeem.body as TextContent).text) as JsonObject
            assertEquals("T1", body.getValue("ticket").jsonPrimitive.content)
            val verifier = body.getValue("verifier").jsonPrimitive.content
            assertEquals(challenge, URL_BASE64.encode(sha256(verifier.encodeToByteArray())))
            assertEquals("""{"crv":"P-256","kty":"EC","x":"xx","y":"yy"}""", body.getValue("key").toString())

            val saved = storedGrant(store.values.getValue("appGrant"))!!
            assertEquals("s1", saved.session.value)
            assertEquals(61_000L, saved.session.expiresAtMs)
            assertEquals("r1", saved.refreshToken)
        }

    @Test
    fun aLinkWithoutATicketFails() =
        runTest {
            val hub = LoginHub()
            val browser = FakeBrowser { AppLink("/step", mapOf("ticket" to "T1")) }
            assertFailsWith<LoginFailed> { testSession(hub.engine, tools = TestTools(browser = browser)).logIn() }
            assertTrue(hub.seen.isEmpty())
        }

    @Test
    fun aRefusedTicketFailsWithTheHubsText() =
        runTest {
            val hub = LoginHub(HttpStatusCode.Unauthorized, """{"error":"ticket expired"}""")
            val browser = FakeBrowser { AppLink(LOGIN_LINK_PATH, mapOf("ticket" to "T1")) }
            val failed =
                assertFailsWith<LoginFailed> { testSession(hub.engine, tools = TestTools(browser = browser)).logIn() }
            assertEquals("The login failed: ticket expired", failed.message)
        }

    @Test
    fun aClosedTabIsACancel() =
        runTest {
            val browser = FakeBrowser { throw LoginCancelled() }
            assertFailsWith<LoginCancelled> {
                testSession(
                    LoginHub().engine,
                    tools = TestTools(browser = browser),
                ).logIn()
            }
        }

    @Test
    fun aFreshSessionIsRenewedOnlyNearItsEnd() =
        runTest {
            val hub = LoginHub()
            val store = MemoryStore("appGrant" to storedGrantOf("old", expiresAtMs = 100_000L))
            val session = testSession(hub.engine, tools = TestTools(store) { 10_000L })
            assertEquals("old", session.freshSession(minLeftMs = 60_000L)?.value)
            assertTrue(hub.seen.isEmpty())
            assertEquals("s1", session.freshSession(minLeftMs = 95_000L)?.value)
            assertEquals(
                "$TEST_HUB/auth/app/renew",
                hub.seen
                    .single()
                    .url
                    .toString(),
            )
        }
}
