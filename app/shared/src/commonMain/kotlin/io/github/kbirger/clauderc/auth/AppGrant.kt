package io.github.kbirger.clauderc.auth

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

private const val MS_PER_SECOND = 1000L

/**
 * The app's hub session: the signed value of the hub's session cookie, which the app sends as a bearer with a proof and
 * puts into the web view's cookies. [expiresAtMs] is when the hub stops taking it.
 */
data class HubSession(
    val name: String,
    val value: String,
    val secure: Boolean,
    val expiresAtMs: Long,
)

/** What the hub gives for a login ticket or a renewal: the session and the identity provider's refresh token. */
data class AppGrant(
    val session: HubSession,
    val refreshToken: String,
)

/** Reads the hub's answer `{cookie: {name, value, secure, maxAge}, refreshToken}`. Null when it is not one. */
fun parseAppGrant(
    text: String,
    nowMs: Long,
): AppGrant? {
    val body = objectOf(text)
    val cookie = body?.get("cookie") as? JsonObject
    val maxAge = cookie?.number("maxAge")
    val refreshToken = body?.text("refreshToken")
    return if (cookie == null || maxAge == null || refreshToken == null) {
        null
    } else {
        grantOf(cookie, refreshToken, nowMs + maxAge * MS_PER_SECOND)
    }
}

/** The grant as the app stores it. */
internal fun AppGrant.toStored(): String =
    buildJsonObject {
        put("name", session.name)
        put("value", session.value)
        put("secure", session.secure)
        put("expiresAtMs", session.expiresAtMs)
        put("refreshToken", refreshToken)
    }.toString()

/** A stored grant, or null when the text is not one. */
internal fun storedGrant(text: String): AppGrant? {
    val body = objectOf(text) ?: return null
    val expiresAtMs = body.number("expiresAtMs")
    val refreshToken = body.text("refreshToken")
    return if (expiresAtMs == null || refreshToken == null) null else grantOf(body, refreshToken, expiresAtMs)
}

/** The session of the members `name`, `value` and `secure` of [fields]. */
private fun grantOf(
    fields: JsonObject,
    refreshToken: String,
    expiresAtMs: Long,
): AppGrant? {
    val name = fields.text("name")
    val value = fields.text("value")
    val secure = (fields["secure"] as? JsonPrimitive)?.booleanOrNull == true
    return if (name == null ||
        value == null
    ) {
        null
    } else {
        AppGrant(HubSession(name, value, secure, expiresAtMs), refreshToken)
    }
}

private fun objectOf(text: String): JsonObject? =
    try {
        Json.parseToJsonElement(text) as? JsonObject
    } catch (ignoredNotJson: SerializationException) {
        null
    }

private fun JsonObject.number(key: String): Long? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
