package io.github.kbirger.clauderc.api

import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

private const val APPROVER = """"approver":{"api":1,"sshDevice":true,"sudoDevices":false}"""
private const val APP_LOGIN = """"approver":{"api":1,"sshDevice":true,"sudoDevices":false,"appLogin":true}"""

class HubConfigTest {
    @Test
    fun aHubWithTheAppLoginLogsTheAppInItself() {
        val config = parseHubConfig("""{"issuer":"https://id.example.com/","client_id":"cli",$APP_LOGIN}""")
        assertEquals(HubLogin.Hub, config.login)
        assertEquals(Approver(api = 1, sshDevice = true, sudoDevices = false, appLogin = true), config.approver)
        assertEquals(HubLogin.Hub, parseHubConfig("""{"login":"hub",$APP_LOGIN}""").login)
    }

    @Test
    fun aHubWithALoginButNoAppLoginCannotTakeTheApp() {
        assertFailsWith<NoAppLogin> {
            parseHubConfig(
                """{"issuer":"https://id.example.com/","client_id":"cli",$APPROVER}""",
            )
        }
    }

    @Test
    fun aTrustedNetworkHubNeedsNoLogin() {
        assertEquals(HubLogin.TrustedNetwork, parseHubConfig("""{"login":"trusted-network",$APPROVER}""").login)
    }

    @Test
    fun aHubWithoutApproverIsTooOld() {
        assertFailsWith<HubTooOld> { parseHubConfig("""{"issuer":"https://id.example.com/","client_id":"cli"}""") }
        assertFailsWith<HubTooOld> { parseHubConfig("""{"login":"trusted-network","approver":{"api":0}}""") }
    }

    @Test
    fun aRedirectOrAWebPageIsNotAHub() =
        runTest {
            val redirect =
                MockEngine { respond("", HttpStatusCode.Found, headersOf(HttpHeaders.Location, "https://id/login")) }
            assertFailsWith<NotAHub> { fetchHubConfig("https://rc.example.com", redirect) }
            val page = MockEngine { respond("<!doctype html>", HttpStatusCode.OK) }
            assertFailsWith<NotAHub> { fetchHubConfig("https://rc.example.com", page) }
        }
}
