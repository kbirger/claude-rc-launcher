package io.github.kbirger.clauderc.auth

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.io.encoding.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals

private val URL_BASE64 = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

private fun part(text: String): JsonObject =
    Json.parseToJsonElement(URL_BASE64.decode(text).decodeToString()) as JsonObject

class AppProofTest {
    @Test
    fun aProofNamesTheCallTheKeyAndTheTime() =
        runTest {
            val proof =
                appProof(FakeSessionKey(), ProofTarget("POST", "$TEST_HUB/cli/api/ssh/unlock?x=1"), 1_700_000_000L)
            val (header, claims, signature) = proof.split(".")
            val head = part(header)
            assertEquals("ES256", head.getValue("alg").jsonPrimitive.content)
            assertEquals("app-proof+jwt", head.getValue("typ").jsonPrimitive.content)
            assertEquals("""{"crv":"P-256","kty":"EC","x":"xx","y":"yy"}""", head.getValue("jwk").toString())
            val body = part(claims)
            assertEquals("POST", body.getValue("htm").jsonPrimitive.content)
            assertEquals("$TEST_HUB/cli/api/ssh/unlock", body.getValue("htu").jsonPrimitive.content)
            assertEquals("1700000000", body.getValue("iat").jsonPrimitive.content)
            assertEquals(64, URL_BASE64.decode(signature).size)
        }

    @Test
    fun eachProofHasItsOwnId() =
        runTest {
            val first = part(appProof(FakeSessionKey(), ProofTarget("GET", TEST_HUB), 0L).split(".")[1])
            val second = part(appProof(FakeSessionKey(), ProofTarget("GET", TEST_HUB), 0L).split(".")[1])
            assertNotEquals(first.getValue("jti"), second.getValue("jti"))
        }
}
