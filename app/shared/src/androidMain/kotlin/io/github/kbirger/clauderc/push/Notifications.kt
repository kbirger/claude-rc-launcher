package io.github.kbirger.clauderc.push

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent

// One notification for each tag of the hub, with Approve and Deny when the message names a request. Approve opens the
// app on the approve sheet: it never signs from the notification, because the owner must see what is signed and the
// key needs the biometric prompt. Deny goes to DenyReceiver, which works with the app closed.

private const val CHANNEL = "requests"
private const val NOTIFICATION_ID = 1

/** The extras of the intents that Approve and Deny send. */
object RequestExtras {
    const val KIND = "io.github.kbirger.clauderc.request.kind"
    const val ID = "io.github.kbirger.clauderc.request.id"
    const val TAG = "io.github.kbirger.clauderc.request.tag"

    fun put(
        intent: Intent,
        request: PushRequest,
        tag: String,
    ): Intent =
        intent
            .putExtra(KIND, kindOf(request))
            .putExtra(ID, request.id)
            .putExtra(TAG, tag)

    /** The request in an intent of Approve or Deny, or null when it has none. */
    fun read(intent: Intent): PushRequest? {
        val id = intent.getStringExtra(ID) ?: return null
        return when (intent.getStringExtra(KIND)) {
            "grant" -> PushRequest.SshGrant(id)
            "sudo" -> PushRequest.SudoRequest(id)
            "change" -> PushRequest.DeviceChange(id)
            else -> null
        }
    }

    private fun kindOf(request: PushRequest): String =
        when (request) {
            is PushRequest.SshGrant -> "grant"
            is PushRequest.SudoRequest -> "sudo"
            is PushRequest.DeviceChange -> "change"
        }
}

/** Shows or removes the notification of a push note. */
fun showNote(
    context: Context,
    note: PushNote,
) {
    val manager = context.getSystemService(NotificationManager::class.java)
    when (note) {
        is PushNote.Close -> manager.cancel(note.tag, NOTIFICATION_ID)
        is PushNote.Show -> {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL, "Requests", NotificationManager.IMPORTANCE_HIGH),
            )
            manager.notify(note.tag, NOTIFICATION_ID, notificationOf(context, note))
        }
    }
}

/** Removes the notification of [tag], after Deny. */
fun cancelNote(
    context: Context,
    tag: String,
) {
    context.getSystemService(NotificationManager::class.java).cancel(tag, NOTIFICATION_ID)
}

private fun notificationOf(
    context: Context,
    note: PushNote.Show,
): Notification {
    val builder =
        Notification
            .Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_lock_lock)
            .setContentTitle(note.title)
            .setContentText(note.body)
            .setStyle(Notification.BigTextStyle().bigText(note.body))
            .setCategory(Notification.CATEGORY_CALL)
            .setAutoCancel(true)
            .setContentIntent(openApp(context, note.request, note.tag))
    note.request?.let { request ->
        builder.addAction(Notification.Action.Builder(null, "Approve", openApp(context, request, note.tag)).build())
        builder.addAction(Notification.Action.Builder(null, "Deny", denyIntent(context, request, note.tag)).build())
    }
    return builder.build()
}

private fun openApp(
    context: Context,
    request: PushRequest?,
    tag: String,
): PendingIntent {
    val launch =
        checkNotNull(
            context.packageManager.getLaunchIntentForPackage(context.packageName),
        ) { "The app has no launcher" }
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
    request?.let { RequestExtras.put(launch, it, tag) }
    return PendingIntent.getActivity(
        context,
        tag.hashCode(),
        launch,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
}

private fun denyIntent(
    context: Context,
    request: PushRequest,
    tag: String,
): PendingIntent {
    val intent = RequestExtras.put(Intent(context, DenyReceiver::class.java), request, tag)
    return PendingIntent.getBroadcast(
        context,
        tag.hashCode(),
        intent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
}
