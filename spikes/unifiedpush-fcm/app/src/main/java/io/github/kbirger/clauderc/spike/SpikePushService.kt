package io.github.kbirger.clauderc.spike

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.app.Notification
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

// Receives the endpoint and the messages from the UnifiedPush distributor (here the embedded FCM one).
class SpikePushService : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet
        val json = """{"endpoint":"${endpoint.url}","keys":{"p256dh":"${keys?.pubKey}","auth":"${keys?.auth}"}}"""
        SpikeStore.saveSubscription(this, json)
        SpikeStore.log(this, "new endpoint, temporary=${endpoint.temporary}")
    }

    override fun onMessage(message: PushMessage, instance: String) {
        val text = message.content.toString(Charsets.UTF_8)
        SpikeStore.log(this, "message decrypted=${message.decrypted}: $text")
        notify(this, text)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        SpikeStore.log(this, "registration failed: $reason")
    }

    override fun onUnregistered(instance: String) {
        SpikeStore.log(this, "unregistered")
    }

    companion object {
        private const val CHANNEL = "requests"

        fun notify(context: Context, text: String) {
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL, "Requests", NotificationManager.IMPORTANCE_HIGH),
            )
            val notification = Notification.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("Push spike")
                .setContentText(text)
                .setStyle(Notification.BigTextStyle().bigText(text))
                .build()
            manager.notify(text.hashCode(), notification)
        }
    }
}
