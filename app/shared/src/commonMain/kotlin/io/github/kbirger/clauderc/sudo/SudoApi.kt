package io.github.kbirger.clauderc.sudo

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.device.DeviceKey
import io.ktor.http.encodeURLPathPart
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

// The sudo routes of the hub that the phone uses (phase 3, docs/api.md): the pending requests and device changes with
// their nonces, the enrolled devices, a device add, and the device ticket of an approval.

/** A sudo request or device change that waits, with the nonce that the device signs. */
data class PendingNonce(
    val id: String,
    val nonce: String,
)

/** A device that the hub knows as enrolled. */
data class EnrolledDevice(
    val kid: String,
    val name: String,
    val approver: String,
)

/** What the hub knows about the devices: the enrolled ones, and the device changes that wait for approval. */
data class DeviceOverview(
    val devices: List<EnrolledDevice>,
    val pendingChanges: List<PendingNonce>,
    /** The kids of the devices that a pending add would add. */
    val pendingAdds: Set<String>,
)

/** The change that a device add began, with the fingerprint that the hub computed, if it gave one. */
data class AddedChange(
    val id: String,
    val fingerprint: String?,
)

/** Which list an approval goes to. */
enum class TicketRoute(
    val path: String,
) {
    Request("requests"),
    Change("devices/changes"),
}

/** The sudo routes of [client]. */
class SudoApi(
    private val client: HubClient,
) {
    /** The sudo request [id] that waits, or null. A pending device change has no node and is no request. */
    suspend fun pendingSudo(id: String): PendingNonce? =
        (client.get("/sudo/requests") as? JsonArray)
            .orEmpty()
            .mapNotNull { it as? JsonObject }
            .firstOrNull { it.text("id") == id && it.text("nodeId").isNotEmpty() }
            ?.let { PendingNonce(it.text("id"), it.text("nonce")) }

    suspend fun overview(): DeviceOverview {
        val body = client.get("/sudo/devices") as? JsonObject ?: error("The hub sent an unexpected answer")
        val pending = body.objects("changes").filter { it.text("state") == "pending" }
        return DeviceOverview(
            devices =
                body
                    .objects(
                        "devices",
                    ).map { EnrolledDevice(it.text("kid"), it.text("name"), it.text("approver")) },
            pendingChanges = pending.map { PendingNonce(it.text("id"), it.text("nonce")) },
            pendingAdds =
                pending
                    .filter { it.text("op") == "device-add" }
                    .mapNotNull { (it["device"] as? JsonObject)?.text("kid") }
                    .toSet(),
        )
    }

    /** Begins the add of [key] as device [name]. The approver is the admin when [approver] is null. */
    suspend fun addDevice(
        name: String,
        approver: String?,
        key: DeviceKey,
    ): AddedChange {
        val body =
            client.post(
                "/sudo/devices",
                buildJsonObject {
                    put("name", name)
                    approver?.let { put("approver", it) }
                    putJsonObject("key") {
                        put("crv", key.crv)
                        put("kty", key.kty)
                        put("x", key.xCoordinate)
                        put("y", key.yCoordinate)
                    }
                },
            ) as? JsonObject ?: error("The hub sent an unexpected answer")
        return AddedChange(body.text("id"), (body["fingerprint"] as? JsonPrimitive)?.content)
    }

    /** Carries [ticket] to the request or change [id]. */
    suspend fun postTicket(
        route: TicketRoute,
        id: String,
        ticket: String,
    ) {
        client.post(
            "/sudo/${route.path}/${id.encodeURLPathPart()}/device-ticket",
            buildJsonObject { put("ticket", ticket) },
        )
    }
}

private fun JsonObject.objects(key: String): List<JsonObject> =
    (this[key] as? JsonArray).orEmpty().mapNotNull {
        it as? JsonObject
    }

private fun JsonObject.text(key: String): String = (this[key] as? JsonPrimitive)?.content.orEmpty()
