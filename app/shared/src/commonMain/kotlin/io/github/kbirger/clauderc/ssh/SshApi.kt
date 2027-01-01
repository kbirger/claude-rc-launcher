package io.github.kbirger.clauderc.ssh

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.api.hostNames
import io.ktor.http.encodeURLPathPart
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlin.io.encoding.Base64

// The SSH routes of the hub that the phone uses (docs/api.md): the vault's state, a pending phone slot, and the SSH
// grants that wait for an approval.

/** The vault as `GET /ssh/status` gives it. */
data class SshStatus(
    val setUp: Boolean,
    val vaultVersion: Int,
)

/** One unlock method of the vault (`GET /ssh/unlock`). */
data class UnlockSlot(
    val id: String,
    val type: String,
)

/** A phone that waits for the owner's confirm. */
data class PendingPhone(
    val id: String,
    val name: String,
    val code: String,
)

data class UnlockInfo(
    val slots: List<UnlockSlot>,
    val pendingPhones: List<PendingPhone>,
)

/** The id that the phone's slot will have, and the 6 digits that the phone shows. */
data class PendingSlot(
    val id: String,
    val code: String,
)

/**
 * An SSH grant that waits for the owner. [nodeName] is the display name of the node, which the owner can change on
 * the hub. The id stays the same. [connect]: an SSH connection asked for the grant, so it has no reason.
 */
data class SshGrant(
    val id: String,
    val nodeId: String,
    val targetId: String,
    val minutes: Int,
    val reason: String?,
    val maintenance: Boolean,
    val nodeName: String = nodeId,
    val connect: Boolean = false,
)

private val SECRET_BASE64 = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

suspend fun sshStatus(client: HubClient): SshStatus {
    val body = client.get("/ssh/status").asObject()
    return SshStatus(setUp = body.flag("setUp") == "true", vaultVersion = body.flag("vaultVersion")?.toIntOrNull() ?: 1)
}

suspend fun unlockInfo(client: HubClient): UnlockInfo {
    val body = client.get("/ssh/unlock").asObject()
    return UnlockInfo(
        slots = body.objects("slots").map { UnlockSlot(it.text("id"), it.text("type")) },
        pendingPhones =
            body
                .objects(
                    "pendingPhones",
                ).map { PendingPhone(it.text("id"), it.text("name"), it.text("code")) },
    )
}

/** Asks to join the vault with the phone's device secret. The owner confirms it on the web within 10 minutes. */
suspend fun pendPhone(
    client: HubClient,
    name: String,
    secret: ByteArray,
): PendingSlot {
    val body =
        client
            .post(
                "/ssh/unlock/slots/pending",
                buildJsonObject {
                    put("name", name)
                    put("secret", SECRET_BASE64.encode(secret))
                },
            ).asObject()
    return PendingSlot(body.text("id"), body.text("code"))
}

/** The grants that wait for an approval, each with the display name of its node. */
suspend fun pendingGrants(client: HubClient): List<SshGrant> {
    val grants =
        (client.get("/ssh/grants") as? JsonArray)
            .orEmpty()
            .mapNotNull { it as? JsonObject }
            .filter { (it["state"] as? JsonPrimitive)?.content == "pending" }
            .map(::grantOf)
    if (grants.isEmpty()) return grants
    val names = hostNames(client)
    return grants.map { grant -> grant.copy(nodeName = names[grant.nodeId] ?: grant.nodeId) }
}

/**
 * Approves a grant with the phone's slot: the unlock is the device secret, as a passkey's PRF output is. A maintenance
 * grant has no minutes.
 */
suspend fun approveGrant(
    client: HubClient,
    grant: SshGrant,
    approval: Approval,
) {
    client.post(
        "/ssh/grants/${grant.id.encodeURLPathPart()}/approve",
        buildJsonObject {
            put("unlock", approval.unlock.toJson())
            if (!grant.maintenance) {
                put("minutes", approval.minutes)
            }
        },
    )
}

/** What the owner chose in the approve sheet: the unlock of the phone's slot and the minutes. */
class Approval(
    val unlock: DeviceUnlock,
    val minutes: Int,
)

/** The unlock of the phone's slot. The caller zeroes [secret] after the call. */
class DeviceUnlock(
    val slotId: String,
    val secret: ByteArray,
) {
    /** The `unlock` of a request body (docs/api.md). */
    internal fun toJson(): JsonObject =
        buildJsonObject {
            put("method", "device")
            put("slotId", slotId)
            put("secret", SECRET_BASE64.encode(secret))
        }
}

private fun grantOf(item: JsonObject): SshGrant =
    SshGrant(
        id = item.text("id"),
        nodeId = item.text("nodeId"),
        targetId = item.text("targetId"),
        minutes = (item["minutes"] as? JsonPrimitive)?.longOrNull?.toInt() ?: 0,
        reason = (item["reason"] as? JsonPrimitive)?.content,
        maintenance = item["maintenance"] is JsonObject,
        connect = item.text("trigger") == "connect",
    )

private fun JsonElement?.asObject(): JsonObject = this as? JsonObject ?: error("The hub sent an unexpected answer")

private fun JsonObject.objects(key: String): List<JsonObject> =
    (this[key] as? JsonArray).orEmpty().mapNotNull {
        it as? JsonObject
    }

private fun JsonObject.text(key: String): String = (this[key] as? JsonPrimitive)?.content.orEmpty()

private fun JsonObject.flag(key: String): String? = (this[key] as? JsonPrimitive)?.content
