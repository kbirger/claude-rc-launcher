package io.github.kbirger.clauderc.shell

import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.auth.FakeBrowser
import io.github.kbirger.clauderc.auth.TestTools
import io.github.kbirger.clauderc.auth.UNUSED_ENGINE
import io.github.kbirger.clauderc.auth.testSession
import io.github.kbirger.clauderc.phone.PhoneRecord
import io.github.kbirger.clauderc.screens.FakeHub
import io.github.kbirger.clauderc.screens.FakeKeys
import io.github.kbirger.clauderc.screens.MapStore
import io.ktor.client.plugins.HttpTimeoutCapability
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

private val OK = HttpStatusCode.OK
private const val SECRET = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"
private const val TARGET = """{"id":"aihub","account":"root","address":"10.0.0.2","port":22,"state":"draft"}"""

private class Unlocker(
    val keys: FakeKeys = FakeKeys(made = true),
    answer: Pair<HttpStatusCode, String> = OK to """{"ok":true}""",
) {
    val hub =
        FakeHub(
            mutableMapOf(
                "/hosts" to (OK to """[{"id":"n1","name":"kirhub"}]"""),
                "/ssh/targets/aihub" to (OK to TARGET),
                "/ssh/targets/aihub/test" to answer,
            ),
        )
    val phone = PhoneRecord(MapStore())
    private val session = testSession(UNUSED_ENGINE, HubLogin.TrustedNetwork, TestTools(MapStore()))
    val ssh = SshUnlocker(ShellParts(hub.client, session, keys, phone, FakeBrowser()))

    suspend fun test(): String {
        phone.saveSlot("s-phone")
        return ssh.test("aihub", "n1").toString()
    }
}

class SshUnlockerTest {
    @Test
    fun aTestPromptsOverTheHubsTargetAndSendsTheDeviceUnlock() =
        runTest {
            val unlocker = Unlocker()
            assertEquals("""{"result":"passed"}""", unlocker.test())
            val prompt = unlocker.keys.prompts.single()
            assertEquals("Test SSH to aihub from kirhub", prompt.title)
            assertEquals("root@10.0.0.2:22 · 1 minute", prompt.subtitle)
            assertEquals(
                """{"node":"n1","unlock":{"method":"device","slotId":"s-phone","secret":"$SECRET"}}""",
                unlocker.hub.bodyOf("/aihub/test"),
            )
            assertTrue(
                unlocker.keys.handedOut
                    .single()
                    .all { it == 0.toByte() },
                "the secret is zeroed after the call",
            )
        }

    @Test
    fun aTestWaitsLongerThanTheHubWaitsForTheNode() =
        runTest {
            val unlocker = Unlocker()
            unlocker.test()
            val wait =
                unlocker.hub.calls
                    .last()
                    .getCapabilityOrNull(HttpTimeoutCapability)
                    ?.socketTimeoutMillis
            assertTrue((wait ?: 0) > 60_000, "the hub gives the node 60 seconds")
        }

    @Test
    fun aFailedTestAnswersTheTextOfTheHub() =
        runTest {
            val unlocker = Unlocker(answer = OK to """{"ok":false,"error":"Permission denied"}""")
            assertEquals("""{"result":"failed","error":"Permission denied"}""", unlocker.test())
        }

    @Test
    fun aClosedPromptIsDeniedAndTestsNothing() =
        runTest {
            val unlocker = Unlocker(FakeKeys(made = true, cancel = true))
            assertEquals("""{"result":"denied"}""", unlocker.test())
            assertTrue(unlocker.hub.calls.none { it.url.encodedPath.endsWith("/test") })
        }

    @Test
    fun aPhoneWithoutASlotCannotTest() =
        runTest {
            val unlocker = Unlocker()
            assertFailsWith<IllegalStateException> { unlocker.ssh.test("aihub", "n1") }
            assertTrue(unlocker.hub.calls.isEmpty())
        }
}
