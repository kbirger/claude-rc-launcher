package io.github.kbirger.clauderc.shell

import io.ktor.http.Url
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

// The messages between the web UI and the app (spec 2026-12-16, decision 5; the web side is
// web/src/lib/shared/appshell.ts). Each message is a JSON string. The page sends `{"id": 1, "type": "approve", ...}`,
// and the app answers `{"id": 1, "ok": true, "value": ...}` or `{"id": 1, "ok": false, "error": "text"}`.

/** The name of the object that the page sees. */
const val BRIDGE_NAME = "ClaudeRcApp"

/** The version of the messages that this app answers. Version 2 added `sshTest`. */
const val BRIDGE_VERSION = 2

/** One message of the page. */
sealed interface BridgeCall {
    val id: Long

    /** Asks [actions] for the answer to this message. */
    suspend fun sendTo(actions: ShellActions): JsonElement

    data class Hello(
        override val id: Long,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement = actions.hello()
    }

    data class Phone(
        override val id: Long,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement = actions.phone()
    }

    data class Approve(
        override val id: Long,
        val kind: String,
        val requestId: String,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement =
            JsonPrimitive(actions.approve(kind, requestId))
    }

    data class Deny(
        override val id: Long,
        val kind: String,
        val requestId: String,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement = JsonPrimitive(actions.deny(kind, requestId))
    }

    data class Join(
        override val id: Long,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement = JsonPrimitive(actions.join())
    }

    data class Leave(
        override val id: Long,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement = JsonPrimitive(actions.leave())
    }

    data class Push(
        override val id: Long,
        val on: Boolean,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement = JsonPrimitive(actions.push(on))
    }

    data class WebSession(
        override val id: Long,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement = JsonNull.also { actions.webSession() }
    }

    data class Logout(
        override val id: Long,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement = JsonNull.also { actions.logout() }
    }

    data class BrowserStep(
        override val id: Long,
        val path: String,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement = JsonPrimitive(actions.browserStep(path))
    }

    /** Adds this phone as a sudo device named [name], or the phone's model name when it is null. */
    data class SudoEnroll(
        override val id: Long,
        val name: String?,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement = actions.sudoEnroll(name)
    }

    /** Tests SSH target [targetId] from [node]. */
    data class SshTest(
        override val id: Long,
        val targetId: String,
        val node: String,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement = actions.sshTest(targetId, node)
    }

    /** A type that this app does not know, or one with missing members. */
    data class Unknown(
        override val id: Long,
        val type: String,
    ) : BridgeCall {
        override suspend fun sendTo(actions: ShellActions): JsonElement =
            error("The app does not know the message \"$type\"")
    }
}

/** The message in [text], or null when it is not one (no id). */
fun parseBridgeCall(text: String): BridgeCall? {
    val body =
        try {
            Json.parseToJsonElement(text) as? JsonObject
        } catch (ignoredNotJson: SerializationException) {
            null
        }
    val id = (body?.get("id") as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull ?: return null
    return callOf(id, body.text("type").orEmpty(), body)
}

/** The messages that carry nothing but their id. */
private val plainCalls: Map<String, (Long) -> BridgeCall> =
    mapOf(
        "hello" to BridgeCall::Hello,
        "phone" to BridgeCall::Phone,
        "join" to BridgeCall::Join,
        "leave" to BridgeCall::Leave,
        "webSession" to BridgeCall::WebSession,
        "logout" to BridgeCall::Logout,
    )

/** The messages that carry members. */
private val bodyCalls: Map<String, (Long, String, JsonObject) -> BridgeCall> =
    mapOf(
        "approve" to ::requestCall,
        "deny" to ::requestCall,
        "push" to ::pushCall,
        "browserStep" to ::stepCall,
        "sshTest" to ::sshTestCall,
        "sudoEnroll" to { id, _, body -> BridgeCall.SudoEnroll(id, body.text("name")) },
    )

private fun callOf(
    id: Long,
    type: String,
    body: JsonObject,
): BridgeCall = plainCalls[type]?.invoke(id) ?: bodyCalls[type]?.invoke(id, type, body) ?: BridgeCall.Unknown(id, type)

private fun requestCall(
    id: Long,
    type: String,
    body: JsonObject,
): BridgeCall {
    val kind = body.text("kind")
    val requestId = body.text("requestId")
    return when {
        kind == null || requestId == null -> BridgeCall.Unknown(id, type)
        type == "approve" -> BridgeCall.Approve(id, kind, requestId)
        else -> BridgeCall.Deny(id, kind, requestId)
    }
}

private fun pushCall(
    id: Long,
    type: String,
    body: JsonObject,
): BridgeCall =
    (body["on"] as? JsonPrimitive)?.booleanOrNull?.let { BridgeCall.Push(id, it) } ?: BridgeCall.Unknown(id, type)

private fun stepCall(
    id: Long,
    type: String,
    body: JsonObject,
): BridgeCall = body.text("path")?.let { BridgeCall.BrowserStep(id, it) } ?: BridgeCall.Unknown(id, type)

private fun sshTestCall(
    id: Long,
    type: String,
    body: JsonObject,
): BridgeCall {
    val targetId = body.text("targetId")
    val node = body.text("node")
    return if (targetId == null || node == null) {
        BridgeCall.Unknown(id, type)
    } else {
        BridgeCall.SshTest(id, targetId, node)
    }
}

/** The answer to message [id]. */
fun bridgeAnswer(
    id: Long,
    value: JsonElement,
): String =
    buildJsonObject {
        put("id", id)
        put("ok", true)
        put("value", value)
    }.toString()

/** The error answer to message [id]. */
fun bridgeError(
    id: Long,
    message: String,
): String =
    buildJsonObject {
        put("id", id)
        put("ok", false)
        put("error", message)
    }.toString()

/** The origin of [hub], as a web view names the origin of a page: scheme, host and a port that is not the default. */
fun originOf(hub: String): String {
    val url = Url(hub)
    val port = if (url.port == url.protocol.defaultPort) "" else ":${url.port}"
    return "${url.protocol.name}://${url.host}$port"
}

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
