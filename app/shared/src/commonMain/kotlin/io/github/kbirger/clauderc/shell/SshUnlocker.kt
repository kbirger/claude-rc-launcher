package io.github.kbirger.clauderc.shell

import io.github.kbirger.clauderc.api.hostNames
import io.github.kbirger.clauderc.platform.KeyPrompt
import io.github.kbirger.clauderc.platform.KeyUseCancelled
import io.github.kbirger.clauderc.ssh.Approval
import io.github.kbirger.clauderc.ssh.DeviceUnlock
import io.github.kbirger.clauderc.ssh.SshTarget
import io.github.kbirger.clauderc.ssh.TestRun
import io.github.kbirger.clauderc.ssh.approveGrant
import io.github.kbirger.clauderc.ssh.pendingGrants
import io.github.kbirger.clauderc.ssh.sshTarget
import io.github.kbirger.clauderc.ssh.testTarget
import io.github.kbirger.clauderc.text.visible
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private const val DENIED = "denied"

/** The prompt for a test of [target] from the node named [nodeName]. The hub's test opens a grant of one minute. */
internal fun testPrompt(
    target: SshTarget,
    nodeName: String,
): KeyPrompt =
    KeyPrompt(
        "Test SSH to ${visible(target.id)} from ${visible(nodeName)}",
        "${visible(target.account)}@${visible(target.address)}:${target.port} · 1 minute",
    )

/** The SSH work that the phone unlocks with its own slot of the vault, each after its own prompt. */
internal class SshUnlocker(
    private val parts: ShellParts,
) {
    /** Approves grant [requestId]. Answers done or denied. */
    suspend fun approve(requestId: String): String {
        val slotId = slotId()
        val grant =
            pendingGrants(parts.client).firstOrNull { it.id == requestId } ?: error("This request no longer waits")
        val done =
            unlocked(slotId, approvePrompt(grant)) { unlock ->
                approveGrant(parts.client, grant, Approval(unlock, grant.minutes))
            }
        return if (done == null) DENIED else "done"
    }

    /** Tests target [targetId] from [node]. Answers `{result, error?}`: passed, failed or denied. */
    suspend fun test(
        targetId: String,
        node: String,
    ): JsonElement {
        val slotId = slotId()
        val target = sshTarget(parts.client, targetId)
        val nodeName = hostNames(parts.client)[node] ?: node
        val outcome =
            unlocked(slotId, testPrompt(target, nodeName)) { unlock ->
                testTarget(parts.client, target.id, TestRun(node, unlock))
            }
        return buildJsonObject {
            put("result", outcome?.let { if (it.passed) "passed" else "failed" } ?: DENIED)
            outcome?.error?.let { put("error", it) }
        }
    }

    private suspend fun slotId(): String = parts.phone.slotId() ?: error("This phone has not joined the vault")

    /** Runs [use] with the unlock of slot [slotId] after [prompt], or answers null when the owner closes the prompt. */
    private suspend fun <Answer : Any> unlocked(
        slotId: String,
        prompt: KeyPrompt,
        use: suspend (DeviceUnlock) -> Answer,
    ): Answer? {
        val secret =
            try {
                parts.keys.slotSecret(prompt)
            } catch (ignoredCancel: KeyUseCancelled) {
                return null
            }
        return try {
            use(DeviceUnlock(slotId, secret))
        } finally {
            secret.fill(0)
        }
    }
}
