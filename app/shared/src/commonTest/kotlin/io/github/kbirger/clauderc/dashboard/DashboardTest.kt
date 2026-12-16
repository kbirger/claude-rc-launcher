package io.github.kbirger.clauderc.dashboard

import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.platform.LoginSettings
import io.github.kbirger.clauderc.settings.HubSettings
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

private const val HUB = "https://rc.example.com"
private val HOSTS = setOf("rc.example.com", "auth.example.com")

class DashboardTest {
    @Test
    fun theHubAndItsLoginStayInTheTab() {
        val oidc = HubLogin.Oidc(LoginSettings("https://auth.example.com/application/o/rc-cli/", "cli", null))
        assertEquals(HOSTS, dashboardHosts(HubSettings(HUB, oidc)))
        assertEquals(setOf("rc.example.com"), dashboardHosts(HubSettings(HUB, HubLogin.TrustedNetwork)))
        assertTrue(staysInDashboard("https://rc.example.com/sessions", HUB, HOSTS))
        assertTrue(staysInDashboard("https://auth.example.com/if/flow/login/", HUB, HOSTS))
    }

    @Test
    fun otherSitesSchemesAndPlainHttpOpenOutside() {
        assertFalse(staysInDashboard("https://github.com/kbirger", HUB, HOSTS))
        assertFalse(staysInDashboard("mailto:owner@example.com", HUB, HOSTS))
        assertFalse(staysInDashboard("http://rc.example.com/", HUB, HOSTS), "no downgrade of an https hub")
        assertFalse(staysInDashboard("not a url", HUB, HOSTS))
        val plain = "http://192.168.1.5:8080"
        assertTrue(staysInDashboard("http://192.168.1.5:8080/instances", plain, setOf("192.168.1.5")))
    }
}
