package io.github.kbirger.clauderc.request

import io.github.kbirger.clauderc.device.DeviceKey

/**
 * A request that the app decoded from the `nonce` it signs. The approve sheets show only these fields, never a summary
 * that the hub wrote. Every type has the canonical text that it came from: the decoder accepts a request only when this
 * text equals the decoded bytes.
 */
sealed interface DecodedRequest {
    val rand: String
    val exp: Long

    /** The canonical JSON text, the same bytes as the decoded nonce. */
    fun canonical(): String
}

/** A sudo request, version 1 (Linux) or 2 (Windows). */
sealed interface SudoRequest : DecodedRequest {
    val node: String
    val user: String
    val runas: String
    val cwd: String
}

/** Version 1: a Linux command as an argument list. */
data class LinuxSudoRequest(
    override val node: String,
    override val user: String,
    override val runas: String,
    override val cwd: String,
    val argv: List<String>,
    override val rand: String,
    override val exp: Long,
) : SudoRequest {
    override fun canonical(): String =
        jsonObject(
            "v" to "1",
            "node" to jsonString(node),
            "user" to jsonString(user),
            "runas" to jsonString(runas),
            "cwd" to jsonString(cwd),
            "argv" to jsonStrings(argv),
            "rand" to jsonString(rand),
            "exp" to exp.toString(),
        )
}

/** Version 2: a Windows command line that runs as SYSTEM. */
data class WindowsSudoRequest(
    override val node: String,
    override val user: String,
    override val runas: String,
    override val cwd: String,
    val prog: String,
    val cmdline: String,
    override val rand: String,
    override val exp: Long,
) : SudoRequest {
    override fun canonical(): String =
        jsonObject(
            "v" to "2",
            "node" to jsonString(node),
            "user" to jsonString(user),
            "runas" to jsonString(runas),
            "cwd" to jsonString(cwd),
            "prog" to jsonString(prog),
            "cmdline" to jsonString(cmdline),
            "rand" to jsonString(rand),
            "exp" to exp.toString(),
        )
}

/** The two operations of a device change. */
enum class ChangeOp(
    val wire: String,
) {
    DeviceAdd("device-add"),
    DeviceRemove("device-remove"),
}

/** The device of a change. A removal holds only [kid]. */
data class ChangeDevice(
    val kid: String,
    val name: String? = null,
    val approver: String? = null,
    val key: DeviceKey? = null,
) {
    internal fun canonical(): String =
        jsonObject(
            "kid" to jsonString(kid),
            "name" to name?.let(::jsonString),
            "approver" to approver?.let(::jsonString),
            "key" to key?.canonical(),
        )
}

/** Version 3: add or remove one pinned device key on each node in [nodes] (phase 3). */
data class DeviceChange(
    val op: ChangeOp,
    val nodes: List<String>,
    val device: ChangeDevice,
    override val rand: String,
    override val exp: Long,
) : DecodedRequest {
    override fun canonical(): String =
        jsonObject(
            "v" to "3",
            "op" to jsonString(op.wire),
            "nodes" to jsonStrings(nodes),
            "device" to device.canonical(),
            "rand" to jsonString(rand),
            "exp" to exp.toString(),
        )
}

/** The decoder refused the request. The message says why, in the words of the Go helper where it has them. */
class RequestRefused(
    message: String,
    cause: Throwable? = null,
) : IllegalArgumentException(message, cause)
