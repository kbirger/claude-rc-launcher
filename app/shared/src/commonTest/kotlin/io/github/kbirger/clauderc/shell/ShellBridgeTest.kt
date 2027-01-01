package io.github.kbirger.clauderc.shell

import io.github.kbirger.clauderc.push.PushRequest
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val HUB = "https://rc.example.com"

/** Actions that record the calls and answer fixed values. */
private class RecordingActions : ShellActions {
    val calls = mutableListOf<String>()

    override suspend fun hello(): JsonElement = JsonPrimitive("hi").also { calls += "hello" }

    override suspend fun phone(): JsonElement = JsonPrimitive("phone").also { calls += "phone" }

    override suspend fun approve(
        kind: String,
        requestId: String,
    ): String = "done".also { calls += "approve $kind $requestId" }

    override suspend fun deny(
        kind: String,
        requestId: String,
    ): String = "done".also { calls += "deny $kind $requestId" }

    override suspend fun sudoEnroll(name: String?): JsonElement =
        JsonPrimitive("enrolled").also {
            calls +=
                "enroll $name"
        }

    override suspend fun sshTest(
        targetId: String,
        node: String,
    ): JsonElement = JsonPrimitive("tested").also { calls += "test $targetId $node" }

    override suspend fun join(): String = "done".also { calls += "join" }

    override suspend fun leave(): String = "done".also { calls += "leave" }

    override suspend fun push(on: Boolean): Boolean = on.also { calls += "push $on" }

    override suspend fun webSession() {
        calls += "webSession"
    }

    override suspend fun logout() {
        calls += "logout"
    }

    override suspend fun browserStep(path: String): String = "cancelled".also { calls += "step $path" }
}

class ShellBridgeTest {
    private val actions = RecordingActions()
    private val bridge = ShellBridge(HUB, actions)

    private suspend fun ask(
        text: String,
        origin: String = HUB,
        mainFrame: Boolean = true,
    ): String? = bridge.answer(text, origin, mainFrame)

    @Test
    fun anApprovalOfTheHubsPageReachesTheAppAndAnswersOnlyTheResult() =
        runTest {
            val answer = ask("""{"id":3,"type":"approve","kind":"ssh","requestId":"g1"}""")
            assertEquals("""{"id":3,"ok":true,"value":"done"}""", answer)
            assertEquals(listOf("approve ssh g1"), actions.calls)
        }

    @Test
    fun aMessageFromAnotherOriginOrAFrameIsIgnored() =
        runTest {
            val text = """{"id":1,"type":"approve","kind":"ssh","requestId":"g1"}"""
            assertNull(ask(text, origin = "https://evil.example.com"))
            assertNull(ask(text, origin = "http://rc.example.com"))
            assertNull(ask(text, mainFrame = false))
            assertTrue(actions.calls.isEmpty())
        }

    @Test
    fun unknownMessagesAndKindsAnswerAnError() =
        runTest {
            assertEquals(
                """{"id":4,"ok":false,"error":"The app does not know the message \"sign\""}""",
                ask("""{"id":4,"type":"sign","payload":"x"}"""),
            )
            assertTrue(ask("""{"id":5,"type":"approve","kind":"sudo"}""")!!.contains(""""ok":false"""))
            assertTrue(ask("""{"id":6,"type":"sshTest","targetId":"t1"}""")!!.contains(""""ok":false"""))
            assertNull(ask("not json"))
            assertNull(ask("""{"type":"hello"}"""))
            assertTrue(actions.calls.isEmpty())
        }

    @Test
    fun eachMessageReachesItsAction() =
        runTest {
            ask("""{"id":1,"type":"hello","version":1}""")
            ask("""{"id":2,"type":"push","on":false}""")
            ask("""{"id":3,"type":"browserStep","path":"/settings/ssh"}""")
            ask("""{"id":4,"type":"webSession"}""")
            ask("""{"id":5,"type":"deny","kind":"ssh","requestId":"g2"}""")
            ask("""{"id":6,"type":"approve","kind":"sudo","requestId":"r1"}""")
            ask("""{"id":7,"type":"sudoEnroll","name":"Pixel"}""")
            ask("""{"id":8,"type":"sudoEnroll"}""")
            ask("""{"id":9,"type":"sshTest","targetId":"t1","node":"kirhub"}""")
            assertEquals(
                listOf(
                    "hello",
                    "push false",
                    "step /settings/ssh",
                    "webSession",
                    "deny ssh g2",
                    "approve sudo r1",
                    "enroll Pixel",
                    "enroll null",
                    "test t1 kirhub",
                ),
                actions.calls,
            )
        }

    @Test
    fun theOriginOfAHubLeavesOutADefaultPort() {
        assertEquals("https://rc.example.com", originOf("https://rc.example.com"))
        assertEquals("https://rc.example.com:8443", originOf("https://rc.example.com:8443"))
        assertEquals("http://192.168.1.5:8080", originOf("http://192.168.1.5:8080"))
    }

    @Test
    fun onlyTheHubsPagesStayInTheShell() {
        assertTrue(staysInShell("https://rc.example.com/sessions", HUB))
        assertFalse(staysInShell("https://auth.example.com/if/flow/login/", HUB))
        assertFalse(staysInShell("http://rc.example.com/", HUB), "no downgrade of an https hub")
        assertFalse(staysInShell("mailto:owner@example.com", HUB))
        assertFalse(staysInShell("not a url", HUB))
        val plain = "http://192.168.1.5:8080"
        assertTrue(staysInShell("http://192.168.1.5:8080/instances", plain))
        assertFalse(staysInShell("http://192.168.1.5:9090/", plain))
        assertEquals("/access?grant=g1", shellPath(PushRequest.SshGrant("g1")))
        assertEquals("/access?sudo-request=s%201", shellPath(PushRequest.SudoRequest("s 1")))
        assertEquals("/access?change=c1", shellPath(PushRequest.DeviceChange("c1")))
        assertEquals("/", shellPath(null))
    }
}
