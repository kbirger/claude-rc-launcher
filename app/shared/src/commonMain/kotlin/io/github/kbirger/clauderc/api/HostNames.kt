package io.github.kbirger.clauderc.api

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * The display name of each host by its id (`GET /hosts`). The owner can rename a host on the hub, and its id stays.
 * A refused list gives no names, so the caller shows the ids.
 */
suspend fun hostNames(client: HubClient): Map<String, String> {
    val hosts =
        try {
            client.get("/hosts") as? JsonArray
        } catch (ignoredRefused: HubRefused) {
            null
        }
    return hosts
        .orEmpty()
        .mapNotNull { it as? JsonObject }
        .map { textOf(it, "id") to textOf(it, "name") }
        .filter { (id, name) -> id.isNotEmpty() && name.isNotEmpty() }
        .toMap()
}

private fun textOf(
    item: JsonObject,
    key: String,
): String = (item[key] as? JsonPrimitive)?.content.orEmpty()
