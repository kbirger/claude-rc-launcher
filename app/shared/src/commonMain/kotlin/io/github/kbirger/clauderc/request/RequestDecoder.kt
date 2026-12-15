package io.github.kbirger.clauderc.request

import io.github.kbirger.clauderc.device.DeviceKey
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlin.io.encoding.Base64

// The decoder of the canonical requests that a device signs: sudo requests of versions 1 and 2
// (elevate/internal/request/request.go, request_v2.go) and device changes of version 3 (change.go, phase 3). It
// accepts what the Go helper accepts and refuses the rest, so the approve sheet never shows a request that the helper
// reads in another way. The tests run it against the helper's vectors.

/** The largest canonical sudo request in bytes (MaxRequestBytes). */
const val MAX_REQUEST_BYTES = 5632

/** The largest canonical device change in bytes (MaxChangeBytes). */
const val MAX_CHANGE_BYTES = 16384

private val NONCE_BASE64 = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

private val HEADER_KEYS = setOf("v", "node", "user", "runas", "cwd", "rand", "exp")
private val LINUX_KEYS = HEADER_KEYS + "argv"
private val WINDOWS_KEYS = HEADER_KEYS + setOf("prog", "cmdline")
private val CHANGE_KEYS = setOf("v", "op", "nodes", "device", "rand", "exp")
private val DEVICE_KEYS = setOf("kid", "name", "approver", "key")
private val KEY_KEYS = setOf("crv", "kty", "x", "y")

/**
 * Decodes the `nonce` of a request: the canonical JSON in base64url without padding. It refuses, with [RequestRefused],
 * any form that is not canonical, any field that the helper would refuse, and a request that is expired or lives too
 * long at [nowSeconds] (Unix time).
 */
fun decodeRequest(
    nonce: String,
    nowSeconds: Long,
): DecodedRequest {
    val raw = nonceBytes(nonce)
    val members = parseObject(utf8Text(raw))
    val request =
        when (val version = Fields(members, "the request").long("v")) {
            VERSION_LINUX -> linuxRequest(Fields(members, "a version 1 request"))
            VERSION_WINDOWS -> windowsRequest(Fields(members, "a version 2 request"))
            VERSION_CHANGE -> deviceChange(Fields(members, "a version 3 change"))
            else -> throw RequestRefused("unsupported version $version")
        }
    requireCanonical(request, raw)
    validate(request, nowSeconds)
    return request
}

private const val VERSION_LINUX = 1L
private const val VERSION_WINDOWS = 2L
private const val VERSION_CHANGE = 3L

private fun nonceBytes(nonce: String): ByteArray =
    try {
        NONCE_BASE64.decode(nonce)
    } catch (error: IllegalArgumentException) {
        throw RequestRefused("the nonce is not base64url", error)
    }

private fun utf8Text(raw: ByteArray): String =
    try {
        raw.decodeToString(throwOnInvalidSequence = true)
    } catch (error: CharacterCodingException) {
        throw RequestRefused("the request is not UTF-8", error)
    }

private fun parseObject(text: String): JsonObject {
    val element =
        try {
            Json.parseToJsonElement(text)
        } catch (error: SerializationException) {
            throw RequestRefused("the request is not JSON", error)
        }
    return element as? JsonObject ?: throw RequestRefused("the request is not a JSON object")
}

private fun linuxRequest(fields: Fields): LinuxSudoRequest {
    fields.allowOnly(LINUX_KEYS)
    return LinuxSudoRequest(
        node = fields.string("node"),
        user = fields.string("user"),
        runas = fields.string("runas"),
        cwd = fields.string("cwd"),
        argv = fields.strings("argv"),
        rand = fields.string("rand"),
        exp = fields.long("exp"),
    )
}

private fun windowsRequest(fields: Fields): WindowsSudoRequest {
    fields.allowOnly(WINDOWS_KEYS)
    return WindowsSudoRequest(
        node = fields.string("node"),
        user = fields.string("user"),
        runas = fields.string("runas"),
        cwd = fields.string("cwd"),
        prog = fields.string("prog"),
        cmdline = fields.string("cmdline"),
        rand = fields.string("rand"),
        exp = fields.long("exp"),
    )
}

private fun deviceChange(fields: Fields): DeviceChange {
    fields.allowOnly(CHANGE_KEYS)
    val wireOp = fields.string("op")
    return DeviceChange(
        op = ChangeOp.entries.firstOrNull { it.wire == wireOp } ?: throw RequestRefused(OP_TEXT),
        nodes = fields.strings("nodes"),
        device = changeDevice(fields.objectOf("device", "the device of a change")),
        rand = fields.string("rand"),
        exp = fields.long("exp"),
    )
}

private fun changeDevice(fields: Fields): ChangeDevice {
    fields.allowOnly(DEVICE_KEYS)
    return ChangeDevice(
        kid = fields.string("kid"),
        name = fields.optionalString("name"),
        approver = fields.optionalString("approver"),
        key = fields.optionalObject("key", "the key of a change")?.let(::deviceKey),
    )
}

private fun deviceKey(fields: Fields): DeviceKey {
    fields.allowOnly(KEY_KEYS)
    return DeviceKey(
        crv = fields.string("crv"),
        kty = fields.string("kty"),
        xCoordinate = fields.string("x"),
        yCoordinate = fields.string("y"),
    )
}

/** The size limit first, as Go's encoder checks it, then the canonical bytes against the decoded ones. */
private fun requireCanonical(
    request: DecodedRequest,
    raw: ByteArray,
) {
    val canonical = request.canonical().encodeToByteArray()
    val (limit, noun) = if (request is DeviceChange) MAX_CHANGE_BYTES to "change" else MAX_REQUEST_BYTES to "request"
    if (canonical.size > limit) {
        throw RequestRefused("$noun is longer than $limit bytes")
    }
    if (!canonical.contentEquals(raw)) {
        throw RequestRefused("request is not in canonical form")
    }
}

internal val OP_TEXT = "op is not ${ChangeOp.DeviceAdd.wire} or ${ChangeOp.DeviceRemove.wire}"
