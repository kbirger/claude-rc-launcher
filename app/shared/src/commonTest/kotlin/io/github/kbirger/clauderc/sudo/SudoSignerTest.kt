package io.github.kbirger.clauderc.sudo

import io.github.kbirger.clauderc.device.DeviceKey
import io.github.kbirger.clauderc.device.deviceId
import io.github.kbirger.clauderc.device.fingerprint
import io.github.kbirger.clauderc.request.CHANGE_VECTORS
import io.github.kbirger.clauderc.screens.FakeHub
import io.github.kbirger.clauderc.screens.FakeKeys
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.io.encoding.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

private val OK = HttpStatusCode.OK
private val PHONE_KEY = DeviceKey("P-256", "EC", "x", "y")
private val PHONE_KID = deviceId(PHONE_KEY)

/** The key of the change vectors: a change of it is a change of this phone itself. */
private val VECTOR_KEY =
    DeviceKey(
        "P-256",
        "EC",
        "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
        "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI",
    )

/** A Linux request of the Go vectors (valid-simple), which lives until 1700000300. */
private const val SUDO_NONCE =
    "eyJ2IjoxLCJub2RlIjoiYWlodWIiLCJ1c2VyIjoiYWxpY2UiLCJydW5hcyI6InJvb3QiLCJjd2QiOiIvaG9tZS9hbGljZSIs" +
        "ImFyZ3YiOlsiL3Vzci9iaW4vYXB0LWdldCIsImluc3RhbGwiLCIteSIsImpxIl0sInJhbmQiOiJNREV5TXpRMU5qYzRPV0Zp" +
        "WTJSbFpnIiwiZXhwIjoxNzAwMDAwMzAwfQ"
private const val SUDO_NOW = 1_700_000_000L

/** The change vectors live until 1800003600, at most 24 hours. */
private const val CHANGE_NOW = 1_800_000_000L

private fun changeNonce(name: String): String =
    Json
        .parseToJsonElement(CHANGE_VECTORS)
        .jsonArray
        .map { it.jsonObject }
        .first { it.getValue("name").jsonPrimitive.content == name }
        .getValue("nonce")
        .jsonPrimitive.content

private fun overview(
    kid: String = PHONE_KID,
    changes: String = "",
): String =
    """{"devices":[{"kid":"$kid","name":"Pixel","approver":"kirill"}],"pinned":[],"changes":[$changes],"nodes":{}}"""

private fun pendingChange(
    id: String,
    nonce: String,
    kid: String = "d-90e14ac6325d3aa2",
): String = """{"id":"$id","op":"device-add","device":{"kid":"$kid"},"nonce":"$nonce","state":"pending"}"""

private class SignerSetup(
    keys: FakeKeys = FakeKeys(made = true),
    now: Long = SUDO_NOW,
    devices: String = overview(),
) {
    val keys = keys
    val hub =
        FakeHub(
            mutableMapOf(
                "/sudo/devices" to (OK to devices),
                "/sudo/requests" to (OK to """[{"id":"r1","nodeId":"aihub","nonce":"$SUDO_NONCE"}]"""),
                "/sudo/requests/r1/device-ticket" to (OK to "{}"),
                "/sudo/devices/changes/c1/device-ticket" to (OK to "{}"),
            ),
        )
    val signer = SudoSigner(hub.client, keys) { now }
}

private fun claimsOf(ticket: String): String =
    Base64.UrlSafe
        .withPadding(Base64.PaddingOption.ABSENT)
        .decode(ticket.split('.')[1])
        .decodeToString()

class SudoSignerTest {
    @Test
    fun aSudoApprovalPromptsOverTheDecodedCommandAndSendsTheTicket() =
        runTest {
            val signer = SignerSetup()
            assertEquals("done", signer.signer.approve(TicketRoute.Request, "r1"))
            val prompt = signer.keys.prompts.single()
            assertEquals("sudo on aihub", prompt.title)
            assertEquals("alice as root: /usr/bin/apt-get install -y jq", prompt.subtitle)
            val ticket =
                Json
                    .parseToJsonElement(signer.hub.bodyOf("/r1/device-ticket"))
                    .jsonObject
                    .getValue("ticket")
                    .jsonPrimitive.content
            assertEquals(signer.keys.signed.single(), ticket.substringBeforeLast('.'))
            assertEquals(
                """{"iss":"claude-rc-device","aud":"claude-rc-elevate","sub":"kirill","nonce":"$SUDO_NONCE",""" +
                    """"iat":$SUDO_NOW,"exp":${SUDO_NOW + 300}}""",
                claimsOf(ticket),
            )
        }

    @Test
    fun aDeviceAddShowsTheFingerprintAndTheNodes() =
        runTest {
            val nonce = changeNonce("add")
            val signer = SignerSetup(now = CHANGE_NOW, devices = overview(changes = pendingChange("c1", nonce)))
            assertEquals("done", signer.signer.approve(TicketRoute.Change, "c1"))
            val prompt = signer.keys.prompts.single()
            assertEquals("Add the sudo device Kir's phone", prompt.title)
            assertTrue(prompt.subtitle.contains("Nodes: node1, node2"), prompt.subtitle)
            assertTrue(prompt.subtitle.contains(fingerprint(VECTOR_KEY).take(4)), prompt.subtitle)
            assertTrue(signer.hub.calls.any { it.url.encodedPath.endsWith("/changes/c1/device-ticket") })
        }

    @Test
    fun aClosedPromptIsDeniedAndSendsNoTicket() =
        runTest {
            val signer = SignerSetup(FakeKeys(made = true, cancel = true))
            assertEquals("denied", signer.signer.approve(TicketRoute.Request, "r1"))
            assertTrue(signer.hub.calls.none { it.url.encodedPath.endsWith("/device-ticket") })
        }

    @Test
    fun aPhoneThatIsNoSudoDeviceOrHasNoKeysCannotApprove() =
        runTest {
            val other = SignerSetup(devices = overview(kid = "d-0000000000000000"))
            assertFailsWith<IllegalStateException> { other.signer.approve(TicketRoute.Request, "r1") }
            val noKeys = SignerSetup(FakeKeys())
            assertFailsWith<IllegalStateException> { noKeys.signer.approve(TicketRoute.Request, "r1") }
        }

    @Test
    fun aRequestOfTheWrongKindAnExpiredOneOrOneThatNoLongerWaitsIsRefused() =
        runTest {
            val signer = SignerSetup(devices = overview(changes = pendingChange("c1", SUDO_NONCE)))
            assertFailsWith<IllegalStateException> { signer.signer.approve(TicketRoute.Change, "c1") }
            assertFailsWith<IllegalStateException> { signer.signer.approve(TicketRoute.Request, "r9") }
            val late = SignerSetup(now = SUDO_NOW + 400)
            assertFailsWith<IllegalStateException> { late.signer.approve(TicketRoute.Request, "r1") }
            assertTrue(signer.keys.prompts.isEmpty() && late.keys.prompts.isEmpty(), "nothing is shown or signed")
        }

    @Test
    fun aPhoneNeverApprovesTheChangeOfItsOwnKey() =
        runTest {
            val keys = FakeKeys(made = true, key = VECTOR_KEY)
            val change = pendingChange("c1", changeNonce("remove"))
            val signer = SignerSetup(keys, CHANGE_NOW, overview(kid = deviceId(VECTOR_KEY), changes = change))
            assertFailsWith<IllegalStateException> { signer.signer.approve(TicketRoute.Change, "c1") }
        }

    @Test
    fun anEnrollSendsThePublicKeyAndChecksTheHubsFingerprint() =
        runTest {
            val signer = SignerSetup()
            val full = fingerprint(PHONE_KEY)
            signer.hub.answers["/sudo/devices"] = OK to """{"id":"c7","fingerprint":"$full"}"""
            val enrolled = signer.signer.enroll("Pixel 9")
            assertEquals("c7", enrolled.changeId)
            assertEquals(full.take(4), enrolled.shortFingerprint.take(4))
            assertEquals(
                """{"name":"Pixel 9","key":{"crv":"P-256","kty":"EC","x":"x","y":"y"}}""",
                signer.hub.bodyOf("/sudo/devices"),
            )
            signer.hub.answers["/sudo/devices"] = OK to """{"id":"c8","fingerprint":"${"0".repeat(64)}"}"""
            assertFailsWith<IllegalStateException> { signer.signer.enroll("Pixel 9") }
        }

    @Test
    fun theStatusSaysWhetherThePhoneIsADeviceOrWaitsForItsAdd() =
        runTest {
            assertEquals(SudoStatus(PHONE_KID, enrolled = true, pendingAdd = false), SignerSetup().signer.status())
            val waiting =
                SignerSetup(devices = overview(kid = "d-0", changes = pendingChange("c1", "n", kid = PHONE_KID)))
            assertEquals(SudoStatus(PHONE_KID, enrolled = false, pendingAdd = true), waiting.signer.status())
            assertNull(SignerSetup(FakeKeys()).signer.status().kid)
        }
}
