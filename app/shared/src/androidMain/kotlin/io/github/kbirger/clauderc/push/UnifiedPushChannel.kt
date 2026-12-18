package io.github.kbirger.clauderc.push

import android.content.Context
import android.util.Log
import io.github.kbirger.clauderc.app.AppServices
import io.github.kbirger.clauderc.platform.PushChannel
import io.github.kbirger.clauderc.platform.PushEvent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.launch
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

// Web Push into the app through UnifiedPush (decision 8, proved by the spike of 2026-12-15). The app carries the
// embedded FCM distributor, so a phone with Play Services needs nothing else, and no Firebase project exists. A phone
// with another distributor (for example ntfy) uses that one. The hub's own web-push sender reaches the endpoint.

private val pushEvents = MutableSharedFlow<PushEvent>(extraBufferCapacity = 8)
private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
private const val LOG_TAG = "clauderc"

/** The push channel of the app. */
class UnifiedPushChannel(
    private val context: Context,
) : PushChannel {
    override val events: Flow<PushEvent> = pushEvents.asSharedFlow()

    override suspend fun register(vapidKey: String) {
        if (UnifiedPush.getSavedDistributor(context) == null) {
            UnifiedPush.saveDistributor(context, pickDistributor())
        }
        UnifiedPush.register(context, vapid = vapidKey)
    }

    override suspend fun unregister() {
        UnifiedPush.unregister(context)
    }

    /** Another distributor that the owner installed, else the embedded FCM distributor of the app itself. */
    private fun pickDistributor(): String =
        UnifiedPush.getDistributors(context).firstOrNull { it != context.packageName } ?: context.packageName
}

/**
 * Gets the endpoint and the messages from the distributor, also with the app closed. A message becomes a notification
 * here. A new endpoint goes to the hub at once when the app is set up, and to the screens through the channel's events.
 */
class AppPushService : PushService() {
    override fun onNewEndpoint(
        endpoint: PushEndpoint,
        instance: String,
    ) {
        val keys = endpoint.pubKeySet ?: return
        val event = PushEvent.NewEndpoint(endpoint.url, keys.pubKey, keys.auth)
        pushEvents.tryEmit(event)
        val services = AppServices.of(this)
        scope.launch {
            runCatching { services.hubClient()?.let { subscribe(it, event) } }
                .onFailure { Log.w(LOG_TAG, "Could not give the hub the push endpoint", it) }
        }
    }

    override fun onMessage(
        message: PushMessage,
        instance: String,
    ) {
        val text = message.content.decodeToString()
        pushEvents.tryEmit(PushEvent.Message(text))
        parsePushNote(text)?.let { showNote(this, it) }
    }

    override fun onRegistrationFailed(
        reason: FailedReason,
        instance: String,
    ) {
        Log.w(LOG_TAG, "Push registration failed: $reason")
    }

    override fun onUnregistered(instance: String) {
        Log.i(LOG_TAG, "Push unregistered")
    }
}
