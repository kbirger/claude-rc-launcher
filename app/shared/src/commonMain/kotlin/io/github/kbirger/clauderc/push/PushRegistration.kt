package io.github.kbirger.clauderc.push

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.platform.PushEvent
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

// The hub's push routes, which the app uses as a browser does: the VAPID key to register with, then the endpoint and
// the keys of the subscription. `PushService` on the hub treats the phone like a browser.

/** The hub's VAPID public key (`GET /push/key`), in base64url. */
suspend fun vapidKey(client: HubClient): String =
    ((client.get("/push/key") as? JsonObject)?.get("key") as? JsonPrimitive)?.content
        ?: error("The hub sent no push key")

/** Gives the hub the phone's Web Push subscription (`POST /push/subscribe`). */
suspend fun subscribe(
    client: HubClient,
    endpoint: PushEvent.NewEndpoint,
) {
    client.post(
        "/push/subscribe",
        buildJsonObject {
            put("endpoint", endpoint.url)
            putJsonObject("keys") {
                put("p256dh", endpoint.p256dh)
                put("auth", endpoint.auth)
            }
        },
    )
}

/** Removes the subscription from the hub (`POST /push/unsubscribe`). */
suspend fun unsubscribe(
    client: HubClient,
    endpointUrl: String,
) {
    client.post("/push/unsubscribe", buildJsonObject { put("endpoint", endpointUrl) })
}
