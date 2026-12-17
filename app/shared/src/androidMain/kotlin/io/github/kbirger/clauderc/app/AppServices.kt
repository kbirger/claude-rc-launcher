package io.github.kbirger.clauderc.app

import android.app.Activity
import android.content.Context
import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.auth.CustomTabLoginBrowser
import io.github.kbirger.clauderc.auth.LoginNeeded
import io.github.kbirger.clauderc.auth.Session
import io.github.kbirger.clauderc.auth.SessionTools
import io.github.kbirger.clauderc.keys.KeystoreSessionKey
import io.github.kbirger.clauderc.settings.HubSettings
import io.github.kbirger.clauderc.settings.HubSettingsStore
import io.github.kbirger.clauderc.store.KeystoreSecureStore
import io.ktor.client.engine.okhttp.OkHttp
import java.lang.ref.WeakReference

/**
 * The parts that the screens, the push service and the Deny action share in one process: the store, the saved hub, and
 * one [Session] for each hub. One session matters: the identity provider rotates the refresh token at each refresh and
 * revokes the whole login when an old one comes back, so two sessions that refresh at once would end the login. A new
 * login opens a browser tab from the open [activity]; without an open screen it fails with [LoginNeeded].
 */
class AppServices(
    context: Context,
) {
    private val appContext = context.applicationContext
    val store = KeystoreSecureStore(appContext.getSharedPreferences(STORE_FILE, Context.MODE_PRIVATE))
    val hubSettings = HubSettingsStore(store)
    val engine = OkHttp.create()

    @Volatile private var activity: WeakReference<Activity>? = null

    /** The browser tab of the login and the passkey steps. The activity hands it the app links. */
    val browser = CustomTabLoginBrowser { activity?.get() }
    private val sessionTools = SessionTools(browser, store, KeystoreSessionKey(), engine, System::currentTimeMillis)
    private val sessions = mutableMapOf<HubSettings, Session>()

    /** The one session of [settings] in this process. */
    fun session(settings: HubSettings): Session =
        synchronized(sessions) {
            sessions.getOrPut(settings) { Session(settings.hub, settings.login, sessionTools) }
        }

    /** The activity that opens browser tabs, or null when it closes. */
    fun attach(open: Activity?) {
        activity = open?.let(::WeakReference)
    }

    /** The client of the saved hub, or null before setup. */
    suspend fun hubClient(): HubClient? {
        val settings = hubSettings.load() ?: return null
        return HubClient(session(settings), engine)
    }

    companion object {
        private const val STORE_FILE = "clauderc-store"

        @Volatile private var shared: AppServices? = null

        /** One set of services for the process, so that the HTTP engine and its connections are shared. */
        fun of(context: Context): AppServices =
            shared ?: synchronized(this) { shared ?: AppServices(context).also { shared = it } }
    }
}
