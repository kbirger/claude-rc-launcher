package io.github.kbirger.clauderc.request

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs

// The change vectors hold valid changes with exp 1800003600, so the tests decode them an hour before.
private const val NOW = 1_800_000_000L
private const val KID = "d-90e14ac6325d3aa2"
private const val KEY_X = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE"
private const val KEY_Y = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI"
private const val KEY = """{"crv":"P-256","kty":"EC","x":"$KEY_X","y":"$KEY_Y"}"""

private fun changeJson(
    op: String = "device-add",
    nodes: String = "[\"node1\"]",
    device: String = """{"kid":"$KID","name":"phone","approver":"alice","key":$KEY}""",
): String = """{"v":3,"op":"$op","nodes":$nodes,"device":$device,"rand":"AAAAAAAAAAAAAAAAAAAAAA","exp":1800003600}"""

private fun refusal(json: String): String =
    assertFailsWith<RequestRefused> {
        decodeRequest(nonceOf(json), NOW)
    }.message.orEmpty()

class DeviceChangeTest {
    @Test
    fun everyChangeVectorDecodesToItsCanonicalText() {
        val vectors = Json.parseToJsonElement(CHANGE_VECTORS).jsonArray.map { it.jsonObject }
        assertEquals(3, vectors.size)
        for (vector in vectors) {
            val name = vector.getValue("name").jsonPrimitive.content
            val canonical = vector.getValue("canonical").jsonPrimitive.content
            assertEquals(nonceOf(canonical), vector.getValue("nonce").jsonPrimitive.content, name)
            val change =
                assertIs<DeviceChange>(decodeRequest(vector.getValue("nonce").jsonPrimitive.content, NOW), name)
            assertEquals(canonical, change.canonical(), name)
        }
    }

    @Test
    fun anAddKeepsTheDeviceAndItsNodes() {
        val change = assertIs<DeviceChange>(decodeRequest(nonceOf(changeJson(nodes = "[\"a\",\"b\"]")), NOW))
        assertEquals(ChangeOp.DeviceAdd, change.op)
        assertEquals(listOf("a", "b"), change.nodes)
        assertEquals("phone", change.device.name)
        assertEquals("AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE", change.device.key?.xCoordinate)
    }

    @Test
    fun theKidMustBeTheIdOfTheKey() {
        val device = """{"kid":"d-0000000000000000","name":"phone","approver":"alice","key":$KEY}"""
        assertEquals("kid is not the id of the key", refusal(changeJson(device = device)))
    }

    @Test
    fun anAddNeedsANameAnApproverAndAP256Key() {
        assertEquals(
            "an add has no name",
            refusal(changeJson(device = """{"kid":"$KID","approver":"alice","key":$KEY}""")),
        )
        assertEquals(
            "an add has no approver",
            refusal(changeJson(device = """{"kid":"$KID","name":"phone","key":$KEY}""")),
        )
        assertEquals(
            "an add has no key",
            refusal(changeJson(device = """{"kid":"$KID","name":"phone","approver":"alice"}""")),
        )
        val shortKey = KEY.replace("AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI", "AgIC")
        val device = """{"kid":"$KID","name":"phone","approver":"alice","key":$shortKey}"""
        assertEquals("key y is not 32 bytes in base64url", refusal(changeJson(device = device)))
    }

    @Test
    fun aRemovalHoldsOnlyAKid() {
        val removal = changeJson(op = "device-remove", device = """{"kid":"$KID"}""")
        assertEquals(ChangeOp.DeviceRemove, assertIs<DeviceChange>(decodeRequest(nonceOf(removal), NOW)).op)
        assertEquals("a removal holds only a kid", refusal(changeJson(op = "device-remove")))
    }

    @Test
    fun theNodesAndTheOpFollowTheHelpersRules() {
        assertEquals("nodes is empty", refusal(changeJson(nodes = "[]")))
        assertEquals("a node name is empty", refusal(changeJson(nodes = "[\"\"]")))
        assertEquals("node a is in the list twice", refusal(changeJson(nodes = "[\"a\",\"b\",\"a\"]")))
        assertEquals(OP_TEXT, refusal(changeJson(op = "device-swap")))
        assertContains(refusal(changeJson().replace("\"approver\"", "\"owner\"")), "unknown field \"owner\"")
    }

    @Test
    fun aChangeLivesAtMostADay() {
        assertEquals(
            "exp is more than 86400 seconds ahead",
            assertFailsWith<RequestRefused> {
                decodeRequest(
                    nonceOf(changeJson()),
                    NOW - 86_400,
                )
            }.message,
        )
    }
}
