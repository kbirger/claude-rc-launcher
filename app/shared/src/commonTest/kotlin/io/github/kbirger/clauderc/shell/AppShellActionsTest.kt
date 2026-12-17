package io.github.kbirger.clauderc.shell

import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.auth.FakeBrowser
import io.github.kbirger.clauderc.auth.HubSession
import io.github.kbirger.clauderc.auth.TestTools
import io.github.kbirger.clauderc.auth.UNUSED_ENGINE
import io.github.kbirger.clauderc.auth.testSession
import io.github.kbirger.clauderc.phone.PhoneRecord
import io.github.kbirger.clauderc.platform.AppLink
import io.github.kbirger.clauderc.platform.LoginCancelled
import io.github.kbirger.clauderc.screens.FakeHub
import io.github.kbirger.clauderc.screens.FakeKeys
import io.github.kbirger.clauderc.screens.MapStore
import io.github.kbirger.clauderc.ssh.SshGrant
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

private val OK = HttpStatusCode.OK
private const val HUB = "https://rc.example.com"
private const val GRANTS =
    """[{"id":"g1","nodeId":"aihub","targetId":"t1","minutes":30,"reason":"deploy","state":"pending"},""" +
        """{"id":"g3","nodeId":"kirhub","targetId":"t2","minutes":0,"state":"pending",""" +
        """"maintenance":{"kind":"sources"}}]"""
private const val SECRET = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"
private const val UNLOCK_JSON = """"unlock":{"method":"device","slotId":"s-phone","secret":"$SECRET"}"""

private class NoPlatform : ShellPlatform {
    var loginEnded = false

    override suspend fun putCookie(
        hub: String,
        session: HubSession?,
    ) = Unit

    override suspend fun pushOn(): Boolean = true

    override suspend fun setPush(on: Boolean): Boolean = on

    override fun androidVersion(): Int = 35

    override suspend fun join(): String = "cancelled"

    override fun loginNeeded() {
        loginEnded = true
    }
}

private class Shell(
    val keys: FakeKeys = FakeKeys(made = true),
    browser: FakeBrowser = FakeBrowser(),
) {
    val hub =
        FakeHub(
            mutableMapOf(
                "/ssh/grants" to (OK to GRANTS),
                "/ssh/grants/g1/approve" to (OK to "{}"),
                "/ssh/grants/g3/approve" to (OK to "{}"),
                "/browser-step" to (OK to """{"url":"$HUB/auth/step?t=x","id":"st1"}"""),
            ),
        )
    val phone = PhoneRecord(MapStore())
    private val session = testSession(UNUSED_ENGINE, HubLogin.TrustedNetwork, TestTools(MapStore()))
    val actions = AppShellActions(HUB, ShellParts(hub.client, session, keys, phone, browser), NoPlatform())
}

class AppShellActionsTest {
    @Test
    fun anApprovalPromptsOverTheHubsOwnDataAndSendsTheDeviceUnlock() =
        runTest {
            val shell = Shell()
            shell.phone.saveSlot("s-phone")
            assertEquals("done", shell.actions.approve("g1"))
            assertEquals("""{$UNLOCK_JSON,"minutes":30}""", shell.hub.bodyOf("/g1/approve"))
            val prompt = shell.keys.prompts.single()
            assertEquals("SSH to t1 from aihub", prompt.title)
            assertEquals("30 minutes · deploy", prompt.subtitle)
            assertTrue(
                shell.keys.handedOut
                    .single()
                    .all { it == 0.toByte() },
                "the secret is zeroed after the call",
            )
        }

    @Test
    fun aMaintenanceGrantHasNoMinutes() =
        runTest {
            val shell = Shell()
            shell.phone.saveSlot("s-phone")
            shell.actions.approve("g3")
            assertEquals("""{$UNLOCK_JSON}""", shell.hub.bodyOf("/g3/approve"))
        }

    @Test
    fun aClosedPromptIsDeniedAndSendsNothing() =
        runTest {
            val shell = Shell(FakeKeys(made = true, cancel = true))
            shell.phone.saveSlot("s-phone")
            assertEquals("denied", shell.actions.approve("g1"))
            assertTrue(shell.hub.calls.none { it.url.encodedPath.endsWith("/approve") })
        }

    @Test
    fun aPhoneWithoutASlotOrARequestThatNoLongerWaitsCannotApprove() =
        runTest {
            val shell = Shell()
            assertFailsWith<IllegalStateException> { shell.actions.approve("g1") }
            shell.phone.saveSlot("s-phone")
            assertFailsWith<IllegalStateException> { shell.actions.approve("g9") }
        }

    @Test
    fun aStepOpensTheHubsLinkAndAnswersItsResult() =
        runTest {
            val browser = FakeBrowser { AppLink("/step", mapOf("id" to "st1", "result" to "done")) }
            val shell = Shell(browser = browser)
            assertEquals("done", shell.actions.browserStep("/settings/ssh"))
            assertEquals("""{"path":"/settings/ssh"}""", shell.hub.bodyOf("/browser-step"))
            assertEquals("$HUB/auth/step?t=x", browser.opened.single())
            assertEquals("cancelled", Shell(browser = FakeBrowser { throw LoginCancelled() }).actions.browserStep("/"))
            val odd = FakeBrowser { AppLink("/login", mapOf("result" to "done")) }
            assertEquals("failed", Shell(browser = odd).actions.browserStep("/"))
        }

    @Test
    fun thePhoneSaysWhetherItJoinedAndWhereItsKeyIs() =
        runTest {
            val shell = Shell()
            assertEquals(
                """{"joined":false,"push":true,"keyStore":"tee","sudoSigner":false}""",
                shell.actions.phone().toString(),
            )
            assertEquals(
                """{"joined":false,"push":true,"keyStore":"none","sudoSigner":false}""",
                Shell(FakeKeys(made = false)).actions.phone().toString(),
            )
        }

    @Test
    fun aGrantsTitleShowsHiddenCharactersAsEscapes() {
        val grant = SshGrant("g1", "ai\u202ehub", "t\n1", 30, null, maintenance = false)
        assertEquals("SSH to t\\n1 from ai\\u202ehub", grantTitle(grant))
        assertEquals("Maintenance of t from n", grantTitle(SshGrant("g2", "n", "t", 0, null, maintenance = true)))
    }
}
