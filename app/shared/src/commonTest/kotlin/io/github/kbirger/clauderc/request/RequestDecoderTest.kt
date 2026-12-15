package io.github.kbirger.clauderc.request

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlin.io.encoding.Base64
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs

private val NONCE = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

internal fun nonceOf(json: String): String = NONCE.encode(json.encodeToByteArray())

private const val RAND = "MDEyMzQ1Njc4OWFiY2RlZg"
private const val NOW = 1_700_000_000L

private fun linuxJson(
    argv: String = "[\"/usr/bin/id\"]",
    exp: Long = NOW + 300,
): String =
    """{"v":1,"node":"aihub","user":"alice","runas":"root","cwd":"/home/alice",""" +
        """"argv":$argv,"rand":"$RAND","exp":$exp}"""

private fun windowsJson(
    prog: String,
    cmdline: String,
): String =
    """{"v":2,"node":"win","user":"PC\\kir","runas":"SYSTEM","cwd":"C:\\Windows\\System32",""" +
        """"prog":"$prog","cmdline":"$cmdline","rand":"$RAND","exp":${NOW + 300}}"""

private fun refusal(json: String): String =
    assertFailsWith<RequestRefused> {
        decodeRequest(nonceOf(json), NOW)
    }.message.orEmpty()

class RequestDecoderTest {
    @Test
    fun everyGoVectorIsDecodedOrRefusedAsTheHelperDoes() {
        val file = Json.parseToJsonElement(REQUEST_VECTORS).jsonObject
        val now = file.getValue("now").jsonPrimitive.long
        val vectors = file.getValue("vectors").jsonArray.map { it.jsonObject }
        assertEquals(true, vectors.size >= 10, "the vector file has its vectors")
        for (vector in vectors) {
            val name = vector.getValue("name").jsonPrimitive.content
            val json = vector.getValue("requestJson").jsonPrimitive.content
            val nonce = nonceOf(json)
            if (vector.getValue("valid").jsonPrimitive.content == "true") {
                assertEquals(json, decodeRequest(nonce, now).canonical(), name)
            } else {
                val refused = assertFailsWith<RequestRefused>(name) { decodeRequest(nonce, now) }
                assertContains(
                    refused.message.orEmpty(),
                    vector.getValue("error").jsonPrimitive.content,
                    message = name,
                )
            }
        }
    }

    @Test
    fun aVersionOneRequestKeepsItsFields() {
        val request = assertIs<LinuxSudoRequest>(decodeRequest(nonceOf(linuxJson()), NOW))
        assertEquals(
            LinuxSudoRequest("aihub", "alice", "root", "/home/alice", listOf("/usr/bin/id"), RAND, NOW + 300),
            request,
        )
    }

    @Test
    fun aVersionTwoRequestIsAWindowsCommandLine() {
        val prog = "C:\\\\Program Files\\\\Git\\\\bin\\\\git.exe"
        val json = windowsJson(prog, "\\\"$prog\\\" status")
        val request = assertIs<WindowsSudoRequest>(decodeRequest(nonceOf(json), NOW))
        assertEquals("C:\\Program Files\\Git\\bin\\git.exe", request.prog)
        assertEquals(json, request.canonical())
    }

    @Test
    fun aVersionTwoRequestFollowsTheHelpersRules() {
        assertEquals("prog is not an .exe file", refusal(windowsJson("C:\\\\x\\\\run.ps1", "C:\\\\x\\\\run.ps1")))
        assertContains(refusal(windowsJson("C:\\\\x\\\\run.cmd", "C:\\\\x\\\\run.cmd")), "batch file")
        assertEquals("prog is not an absolute path", refusal(windowsJson("C:/x/run.exe", "C:/x/run.exe")))
        assertEquals("cmdline does not start with prog", refusal(windowsJson("C:\\\\x\\\\a.exe", "C:\\\\x\\\\b.exe")))
        assertEquals(
            "cmdline does not start with prog",
            refusal(windowsJson("C:\\\\a b\\\\c.exe", "C:\\\\a b\\\\c.exe")),
        )
    }

    @Test
    fun theTimeMustBeInTheLifetimeOfTheRequest() {
        assertEquals("request is expired", refusal(linuxJson(exp = NOW)))
        assertEquals("exp is more than 600 seconds ahead", refusal(linuxJson(exp = NOW + 601)))
    }

    @Test
    fun formsThatAreNotCanonicalAreRefused() {
        assertEquals("request is not in canonical form", refusal(linuxJson().replace("\"exp\":", "\"exp\": ")))
        assertEquals("request is not in canonical form", refusal(linuxJson().replace("/home/alice", "\\/home\\/alice")))
        assertEquals("request is not in canonical form", refusal(linuxJson(argv = "[\"/usr/bin/id\",\"\\u0041\"]")))
        assertContains(refusal(linuxJson().replace("${NOW + 300}", "${NOW + 300}.0")), "wrong type")
        assertContains(refusal(linuxJson().replace("\"v\":1", "\"v\":\"1\"")), "wrong type")
        assertContains(refusal(linuxJson(argv = "null")), "wrong type")
        assertContains(refusal(linuxJson().replace(",\"rand\":\"$RAND\"", "")), "missing")
        assertEquals("unsupported version 4", refusal(linuxJson().replace("\"v\":1", "\"v\":4")))
    }

    @Test
    fun aNonceThatIsNotBase64UrlOrJsonIsRefused() {
        assertContains(assertFailsWith<RequestRefused> { decodeRequest("a+b/", NOW) }.message.orEmpty(), "base64url")
        assertContains(
            assertFailsWith<RequestRefused> { decodeRequest(nonceOf("[1]"), NOW) }.message.orEmpty(),
            "object",
        )
        val notUtf8 = NONCE.encode(byteArrayOf(0x7b, 0xff.toByte(), 0x7d))
        assertContains(assertFailsWith<RequestRefused> { decodeRequest(notUtf8, NOW) }.message.orEmpty(), "UTF-8")
    }
}
