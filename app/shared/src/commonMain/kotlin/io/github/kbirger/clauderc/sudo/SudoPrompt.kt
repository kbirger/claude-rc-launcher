package io.github.kbirger.clauderc.sudo

import io.github.kbirger.clauderc.device.fingerprint
import io.github.kbirger.clauderc.device.shortFingerprint
import io.github.kbirger.clauderc.platform.KeyPrompt
import io.github.kbirger.clauderc.request.ChangeOp
import io.github.kbirger.clauderc.request.DecodedRequest
import io.github.kbirger.clauderc.request.DeviceChange
import io.github.kbirger.clauderc.request.LinuxSudoRequest
import io.github.kbirger.clauderc.request.WindowsSudoRequest
import io.github.kbirger.clauderc.text.visible

// The prompt of a sudo approval shows only what the app decoded from the nonce that it signs, never text that the hub
// wrote (spec 2026-12-15, decision 10). Hidden characters show as escapes.

/** The prompt over [request]. */
fun sudoPrompt(request: DecodedRequest): KeyPrompt =
    when (request) {
        is LinuxSudoRequest ->
            KeyPrompt(
                "sudo on ${visible(request.node)}",
                "${visible(
                    request.user,
                )} as ${visible(request.runas)}: ${request.argv.joinToString(" ") { visible(it) }}",
            )
        is WindowsSudoRequest ->
            KeyPrompt(
                "Administrator on ${visible(request.node)}",
                "${visible(request.user)}: ${visible(request.cmdline)}",
            )
        is DeviceChange -> changePrompt(request)
    }

private fun changePrompt(change: DeviceChange): KeyPrompt {
    val device = change.device
    val nodes = "Nodes: ${change.nodes.joinToString(", ") { visible(it) }}"
    return if (change.op == ChangeOp.DeviceAdd) {
        val short = device.key?.let { shortFingerprint(fingerprint(it)) }.orEmpty()
        KeyPrompt(
            "Add the sudo device ${visible(device.name.orEmpty())}",
            "It can approve every sudo command on these nodes. Fingerprint $short · $nodes",
        )
    } else {
        KeyPrompt("Remove the sudo device ${visible(device.name ?: device.kid)}", nodes)
    }
}
