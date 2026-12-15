package io.github.kbirger.clauderc.app

import android.content.Context
import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.auth.AppAuthLoginBrowser
import io.github.kbirger.clauderc.auth.LoginNeeded
import io.github.kbirger.clauderc.auth.Session
import io.github.kbirger.clauderc.settings.HubSettingsStore
import io.github.kbirger.clauderc.store.KeystoreSecureStore
import io.ktor.client.engine.okhttp.OkHttp

/**
 * The parts that the push service and the Deny action need with the app's screens closed: the store, the saved hub,
 * and a client for it that can renew its login (a refresh needs no screen). A new login needs the activity, so here it
 * fails with [LoginNeeded].
 */
class AppServices(
    context: Context,
) {
    private val appContext = context.applicationContext
    val store = KeystoreSecureStore(appContext.getSharedPreferences(STORE_FILE, Context.MODE_PRIVATE))
    val hubSettings = HubSettingsStore(store)
    val engine = OkHttp.create()

    /** The client of the saved hub, or null before setup. */
    suspend fun hubClient(): HubClient? {
        val settings = hubSettings.load() ?: return null
        val browser = AppAuthLoginBrowser(appContext) { throw LoginNeeded() }
        return HubClient(Session(settings.hub, settings.login, browser, store), engine)
    }

    companion object {
        private const val STORE_FILE = "clauderc-store"

        @Volatile private var shared: AppServices? = null

        /** One set of services for the process, so that the HTTP engine and its connections are shared. */
        fun of(context: Context): AppServices =
            shared ?: synchronized(this) { shared ?: AppServices(context).also { shared = it } }
    }
}
