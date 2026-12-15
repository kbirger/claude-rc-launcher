package io.github.kbirger.clauderc.spike

import android.content.Context

// Throwaway spike code. The subscription and a short log live in shared preferences.
object SpikeStore {
    private const val PREFS = "spike"
    private const val SUBSCRIPTION = "subscription"
    private const val LOG = "log"
    private const val MAX_LOG_CHARS = 4000

    fun saveSubscription(context: Context, json: String) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(SUBSCRIPTION, json).commit()
    }

    fun subscription(context: Context): String =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(SUBSCRIPTION, null) ?: "(none yet)"

    fun log(context: Context, line: String) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val stamped = "${java.time.Instant.now()} $line"
        val text = (stamped + "\n" + (prefs.getString(LOG, "") ?: "")).take(MAX_LOG_CHARS)
        prefs.edit().putString(LOG, text).commit()
    }

    fun logText(context: Context): String =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(LOG, "") ?: ""
}
