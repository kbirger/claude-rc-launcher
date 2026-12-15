package io.github.kbirger.clauderc.push

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.auth.Session
import io.github.kbirger.clauderc.platform.LoginBrowser
import io.github.kbirger.clauderc.platform.LoginSettings
import io.github.kbirger.clauderc.platform.LoginTokens
import io.github.kbirger.clauderc.platform.PushEvent
import io.github.kbirger.clauderc.platform.SecureStore
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

private object NoLogin : LoginBrowser {
    override suspend fun login(settings: LoginSettings): LoginTokens = error("no login in this test")

    override suspend fun refresh(
        settings: LoginSettings,
        refreshToken: String,
    ): LoginTokens = error("no refresh in this test")
}

private object NoStore : SecureStore {
    override suspend fun read(name: String): String? = null

    override suspend fun write(
        name: String,
        value: String,
    ) = Unit

    override suspend fun delete(name: String) = Unit
}

private fun recordingClient(seen: MutableList<HttpRequestData>): HubClient =
    HubClient(
        Session("https://rc.example.com", HubLogin.TrustedNetwork, NoLogin, NoStore),
        MockEngine { request ->
            seen += request
            respond("""{"key":"BKey"}""", HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, "application/json"))
        },
    )

class PushNoteTest {
    @Test
    fun anSshRequestShowsWithApproveAndDeny() {
        val note =
            parsePushNote(
                """{"title":"SSH request","body":"kir wants aihub","url":"/access","tag":"grant-g1","grantId":"g1"}""",
            )
        assertEquals(PushNote.Show("grant-g1", "SSH request", "kir wants aihub", PushRequest.SshGrant("g1")), note)
    }

    @Test
    fun aSudoRequestAndADeviceChangeNameTheirRequest() {
        val sudo = parsePushNote("""{"title":"sudo","body":"","url":"/","tag":"sudo-s1","sudoRequestId":"s1"}""")
        assertEquals(PushRequest.SudoRequest("s1"), (sudo as PushNote.Show).request)
        val change = parsePushNote("""{"title":"New device","body":"","url":"/","tag":"change-c1","changeId":"c1"}""")
        assertEquals(PushRequest.DeviceChange("c1"), (change as PushNote.Show).request)
    }

    @Test
    fun aCloseMessageRemovesTheNotificationOfItsTag() {
        assertEquals(
            PushNote.Close("grant-g1"),
            parsePushNote("""{"title":"","body":"","url":"/","tag":"grant-g1","close":true}"""),
        )
    }

    @Test
    fun aMessageWithoutTagOrTitleIsNotShown() {
        assertNull(parsePushNote("""{"title":"x","body":"y"}"""))
        assertNull(parsePushNote("""{"tag":"t","body":"y"}"""))
        assertNull(parsePushNote("not json"))
        assertEquals(null, (parsePushNote("""{"title":"Test","tag":"t"}""") as PushNote.Show).request)
    }

    @Test
    fun denyHitsTheRouteOfEachKindOfRequest() =
        runTest {
            val seen = mutableListOf<HttpRequestData>()
            val client = recordingClient(seen)
            deny(client, PushRequest.SshGrant("g/1"))
            deny(client, PushRequest.SudoRequest("s1"))
            deny(client, PushRequest.DeviceChange("c1"))
            assertEquals(
                listOf(
                    "/cli/api/ssh/grants/g%2F1/deny",
                    "/cli/api/sudo/requests/s1/deny",
                    "/cli/api/sudo/devices/changes/c1/deny",
                ),
                seen.map { it.url.encodedPath },
            )
            assertEquals(setOf("POST"), seen.map { it.method.value }.toSet())
        }

    @Test
    fun theSubscriptionGoesToTheHubAsABrowserSendsIt() =
        runTest {
            val seen = mutableListOf<HttpRequestData>()
            val client = recordingClient(seen)
            assertEquals("BKey", vapidKey(client))
            subscribe(client, PushEvent.NewEndpoint("https://fcm.googleapis.com/fcm/send/t", "pk", "au"))
            val body = (seen.last().body as TextContent).text
            assertEquals(
                """{"endpoint":"https://fcm.googleapis.com/fcm/send/t","keys":{"p256dh":"pk","auth":"au"}}""",
                body,
            )
        }
}
