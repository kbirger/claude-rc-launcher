package io.github.kbirger.clauderc.platform

import kotlinx.coroutines.flow.Flow

/** What the push channel reports: a new endpoint to give the hub, or a message from the hub. */
sealed interface PushEvent {
    /** The Web Push subscription of the phone, in the form the hub's `/push/subscribe` takes. */
    data class NewEndpoint(
        val url: String,
        val p256dh: String,
        val auth: String,
    ) : PushEvent

    /** A decrypted message from the hub. */
    data class Message(
        val body: String,
    ) : PushEvent
}

/** Web Push into the app, through UnifiedPush and its embedded FCM distributor. */
interface PushChannel {
    /** Registers with the hub's VAPID public key. The endpoint arrives in `events`. */
    suspend fun register(vapidKey: String)

    suspend fun unregister()

    val events: Flow<PushEvent>
}
