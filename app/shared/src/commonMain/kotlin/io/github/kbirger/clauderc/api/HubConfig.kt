package io.github.kbirger.clauderc.api

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull

/** What the hub offers the app (`approver` in `GET /cli/config`). */
data class Approver(
    val api: Int,
    val sshDevice: Boolean,
    val sudoDevices: Boolean,
    /** The hub logs the app in itself (the `/auth/app/` routes). */
    val appLogin: Boolean = false,
)

/** How the app logs in: through the hub (spec 2026-12-16, decision 1), or no login on a hub in trusted-network mode. */
enum class HubLogin {
    Hub,
    TrustedNetwork,
}

/** The answer of `GET /cli/config`. */
data class HubConfig(
    val login: HubLogin,
    val approver: Approver,
)

/** The hub answers `/cli/config` without `approver`: it runs a release from before the app. */
class HubTooOld : IllegalStateException("This hub is too old for the app. Update the hub first.")

/** The hub has a login but cannot log the app in: it is too old, or it runs behind a proxy login (proxy-jwt). */
class NoAppLogin :
    IllegalStateException(
        "This hub cannot log the app in. Update the hub. A hub behind a proxy login does not work with the app.",
    )

/** `/cli/config` gave no settings: a redirect, an error status or a web page. */
class NotAHub(
    reason: String,
    cause: Throwable? = null,
) : IllegalStateException(reason, cause)

/** The first API version of the app's routes. */
const val APPROVER_API = 1

/** Reads the JSON of `/cli/config`. A hub without `approver` gives [HubTooOld]. */
fun parseHubConfig(text: String): HubConfig {
    val body = parseObject(text) ?: throw NotAHub("The hub's /cli/config is not a JSON object")
    val approver = approverOf(body["approver"] as? JsonObject) ?: throw HubTooOld()
    return HubConfig(loginOf(body, approver), approver)
}

private fun parseObject(text: String): JsonObject? =
    try {
        Json.parseToJsonElement(text) as? JsonObject
    } catch (error: SerializationException) {
        throw NotAHub("The hub's /cli/config is not JSON: ${error.message}", error)
    }

private fun approverOf(member: JsonObject?): Approver? {
    val api = member?.flag("api")?.intOrNull?.takeIf { it >= APPROVER_API } ?: return null
    return Approver(
        api = api,
        sshDevice = member.flag("sshDevice")?.booleanOrNull == true,
        sudoDevices = member.flag("sudoDevices")?.booleanOrNull == true,
        appLogin = member.flag("appLogin")?.booleanOrNull == true,
    )
}

private fun loginOf(
    body: JsonObject,
    approver: Approver,
): HubLogin =
    when {
        body.text("login") == "trusted-network" -> HubLogin.TrustedNetwork
        approver.appLogin -> HubLogin.Hub
        else -> throw NoAppLogin()
    }

private fun JsonObject.flag(key: String): JsonPrimitive? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
