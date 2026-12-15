package io.github.kbirger.clauderc.api

import io.github.kbirger.clauderc.platform.LoginSettings
import io.github.kbirger.clauderc.platform.scope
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

class HubConfigTest {
    @Test
    fun anOidcHubGivesTheCliClient() {
        val config =
            parseHubConfig(
                """{"issuer":"https://id.example.com/","client_id":"cli","role_scope":"rc_roles",$APPROVER}""",
            )
        assertEquals(HubLogin.Oidc(LoginSettings("https://id.example.com/", "cli", "rc_roles")), config.login)
        assertEquals(Approver(api = 1, sshDevice = true, sudoDevices = false), config.approver)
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
    fun aRoleScopeThatIsNotOnePlainTokenIsDropped() {
        val config = parseHubConfig("""{"issuer":"https://id","client_id":"cli","role_scope":"a b",$APPROVER}""")
        val login = config.login as HubLogin.Oidc
        assertEquals(null, login.settings.roleScope)
        assertEquals("openid email profile offline_access", login.settings.scope())
        assertEquals("openid email profile offline_access rc", login.settings.copy(roleScope = "rc").scope())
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
