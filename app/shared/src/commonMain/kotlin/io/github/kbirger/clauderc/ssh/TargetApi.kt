package io.github.kbirger.clauderc.ssh

import io.github.kbirger.clauderc.api.HubClient
import io.ktor.http.encodeURLPathPart
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A machine that the nodes reach with SSH, as `GET /ssh/targets/:id` gives it. */
data class SshTarget(
    val id: String,
    val account: String,
    val address: String,
    val port: String,
)

/** How the test of a target ended. [error] is the text of ssh or of the node. */
data class TargetTest(
    val passed: Boolean,
    val error: String?,
)

/** The hub waits up to 60 seconds for the node that runs the test. */
private const val TEST_WAIT_MS = 90_000L

suspend fun sshTarget(
    client: HubClient,
    id: String,
): SshTarget {
    val body = client.get(targetPath(id)).asTarget()
    return SshTarget(body.text("id"), body.text("account"), body.text("address"), body.text("port"))
}

/** One test: the id of the [node] that connects, and the unlock of the phone's slot. */
class TestRun(
    val node: String,
    val unlock: DeviceUnlock,
)

/** Tests target [id] from the node of [run]. A target that passes becomes ready. */
suspend fun testTarget(
    client: HubClient,
    id: String,
    run: TestRun,
): TargetTest {
    val body =
        buildJsonObject {
            put("node", run.node)
            put("unlock", run.unlock.toJson())
        }
    val answer = client.post("${targetPath(id)}/test", body, TEST_WAIT_MS).asTarget()
    val passed = (answer["ok"] as? JsonPrimitive)?.booleanOrNull == true
    return TargetTest(passed, answer.text("error").ifEmpty { null })
}

private fun targetPath(id: String): String = "/ssh/targets/${id.encodeURLPathPart()}"

private fun JsonElement?.asTarget(): JsonObject = this as? JsonObject ?: error("The hub sent an unexpected answer")

private fun JsonObject.text(key: String): String = (this[key] as? JsonPrimitive)?.content.orEmpty()
