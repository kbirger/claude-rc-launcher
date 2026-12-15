package io.github.kbirger.clauderc.api

import io.github.kbirger.clauderc.platform.LoginSettings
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
)

/** How the app logs in: the CLI's OIDC client, or no login on a hub in trusted-network mode. */
sealed interface HubLogin {
    data class Oidc(
        val settings: LoginSettings,
    ) : HubLogin

    data object TrustedNetwork : HubLogin
}

/** The answer of `GET /cli/config`. */
data class HubConfig(
    val login: HubLogin,
    val approver: Approver,
)

/** The hub answers `/cli/config` without `approver`: it runs a release from before the app. */
class HubTooOld : IllegalStateException("This hub is too old for the app. Update the hub first.")

/** `/cli/config` gave no settings: a redirect, an error status or a web page. */
class NotAHub(
    reason: String,
    cause: Throwable? = null,
) : IllegalStateException(reason, cause)

/** The first API version of the app's routes. */
const val APPROVER_API = 1

private val ROLE_SCOPE = Regex("^[\\w.:-]{1,64}$")

/** Reads the JSON of `/cli/config`. A hub without `approver` gives [HubTooOld]. */
fun parseHubConfig(text: String): HubConfig {
    val body = parseObject(text) ?: throw NotAHub("The hub's /cli/config is not a JSON object")
    val approver = approverOf(body["approver"] as? JsonObject) ?: throw HubTooOld()
    return HubConfig(loginOf(body), approver)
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
    )
}

private fun loginOf(body: JsonObject): HubLogin {
    if (body.text("login") == "trusted-network") {
        return HubLogin.TrustedNetwork
    }
    val issuer = body.text("issuer") ?: throw NotAHub("The hub's /cli/config names no issuer")
    val clientId = body.text("client_id") ?: throw NotAHub("The hub's /cli/config names no client")
    // Only a plain token is used, so the value cannot add a scope or break the request (as in the CLI).
    val roleScope = body.text("role_scope")?.takeIf { ROLE_SCOPE.matches(it) }
    return HubLogin.Oidc(LoginSettings(issuer, clientId, roleScope))
}

private fun JsonObject.flag(key: String): JsonPrimitive? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }

private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
