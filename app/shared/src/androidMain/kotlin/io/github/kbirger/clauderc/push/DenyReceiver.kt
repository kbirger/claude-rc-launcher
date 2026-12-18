package io.github.kbirger.clauderc.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import io.github.kbirger.clauderc.app.AppServices
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * The Deny action of a notification. It denies the request through the saved hub's client, with no unlock, and works
 * with the app's screens closed. When the deny fails (no network, the login expired), the notification stays, so the
 * owner can open the app instead.
 */
class DenyReceiver : BroadcastReceiver() {
    override fun onReceive(
        context: Context,
        intent: Intent,
    ) {
        val request = RequestExtras.read(intent) ?: return
        val tag = intent.getStringExtra(RequestExtras.TAG) ?: return
        val pending = goAsync()
        scope.launch {
            try {
                runCatching { AppServices.of(context).hubClient()?.let { deny(it, request) } }
                    .onSuccess { cancelNote(context, tag) }
                    .onFailure { Log.w(LOG_TAG, "Deny failed", it) }
            } finally {
                pending.finish()
            }
        }
    }

    private companion object {
        const val LOG_TAG = "clauderc"
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    }
}
