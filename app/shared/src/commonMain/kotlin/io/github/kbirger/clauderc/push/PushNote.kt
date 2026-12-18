package io.github.kbirger.clauderc.push

import io.github.kbirger.clauderc.api.HubClient
import io.ktor.http.encodeURLPathPart
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// The push messages of the hub (PushMessage in server/src/push/PushService.ts): title, body, tag, the id of the request
// that the message is about, and close: true when the request was answered or expired. The web's service worker reads
// the same messages (web/src/lib/features/push/worker.ts).

/** The request that a notification is about, and the route that denies it. */
sealed interface PushRequest {
    val id: String

    /** The path under `/cli/api` that denies the request. Deny needs no unlock. */
    fun denyPath(): String

    data class SshGrant(
        override val id: String,
    ) : PushRequest {
        override fun denyPath(): String = "/ssh/grants/${id.encodeURLPathPart()}/deny"
    }

    data class SudoRequest(
        override val id: String,
    ) : PushRequest {
        override fun denyPath(): String = "/sudo/requests/${id.encodeURLPathPart()}/deny"
    }

    /** A pending device change of phase 3, so that a second phone can approve a new one. */
    data class DeviceChange(
        override val id: String,
    ) : PushRequest {
        override fun denyPath(): String = "/sudo/devices/changes/${id.encodeURLPathPart()}/deny"
    }
}

/** What the phone does with one push message. */
sealed interface PushNote {
    val tag: String

    /** Shows a notification, one for each tag. Approve and Deny show when [request] is known. */
    data class Show(
        override val tag: String,
        val title: String,
        val body: String,
        val request: PushRequest?,
    ) : PushNote

    /** Removes the notification of the tag quietly: the request was answered or expired. */
    data class Close(
        override val tag: String,
    ) : PushNote
}

/** The note of a push message, or null when the text is not a message of the hub. */
fun parsePushNote(text: String): PushNote? = jsonObject(text)?.let(::noteOf)

private fun noteOf(message: JsonObject): PushNote? {
    val tag = message.text("tag")
    val title = message.text("title")
    val close = (message["close"] as? JsonPrimitive)?.content == "true"
    return when {
        tag == null -> null
        close -> PushNote.Close(tag)
        title == null -> null
        else -> PushNote.Show(tag, title, message.text("body").orEmpty(), requestOf(message))
    }
}

private fun requestOf(message: JsonObject): PushRequest? {
    val grant = message.text("grantId")?.let(PushRequest::SshGrant)
    val sudo = message.text("sudoRequestId")?.let(PushRequest::SudoRequest)
    return grant ?: sudo ?: message.text("changeId")?.let(PushRequest::DeviceChange)
}

/** Denies the request of a notification. Works with the app's screens closed. */
suspend fun deny(
    client: HubClient,
    request: PushRequest,
) {
    client.post(request.denyPath())
}

private fun jsonObject(text: String): JsonObject? =
    try {
        Json.parseToJsonElement(text) as? JsonObject
    } catch (ignoredNotJson: SerializationException) {
        null
    }

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
