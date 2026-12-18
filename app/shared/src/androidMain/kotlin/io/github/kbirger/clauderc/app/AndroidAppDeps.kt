package io.github.kbirger.clauderc.app

import android.app.NotificationManager
import android.content.Context
import android.os.Build
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.net.toUri
import androidx.fragment.app.FragmentActivity
import io.github.kbirger.clauderc.AppDeps
import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.api.fetchHubConfig
import io.github.kbirger.clauderc.auth.HubSession
import io.github.kbirger.clauderc.auth.Session
import io.github.kbirger.clauderc.keys.BiometricKeyUnlocker
import io.github.kbirger.clauderc.keys.KeystoreDeviceKeys
import io.github.kbirger.clauderc.phone.PhoneRecord
import io.github.kbirger.clauderc.platform.DeviceKeys
import io.github.kbirger.clauderc.platform.LoginBrowser
import io.github.kbirger.clauderc.push.UnifiedPushChannel
import io.github.kbirger.clauderc.push.vapidKey
import io.github.kbirger.clauderc.screens.ConnectSteps
import io.github.kbirger.clauderc.settings.HubSettings

private const val KEYS_FILE = "clauderc-keys"
private const val PUSH_OFF = "pushOff"

/** The Android parts of the screens. */
class AndroidAppDeps(
    private val activity: FragmentActivity,
) : AppDeps {
    private val services = AppServices.of(activity).also { it.attach(activity) }

    override val keys: DeviceKeys =
        KeystoreDeviceKeys(
            activity.getSharedPreferences(KEYS_FILE, Context.MODE_PRIVATE),
            BiometricKeyUnlocker { activity },
        )

    override val phone = PhoneRecord(services.store)

    override val connectSteps =
        ConnectSteps(
            fetchConfig = { hub -> fetchHubConfig(hub, services.engine) },
            logIn = { settings -> session(settings).logIn() },
            save = { settings -> services.hubSettings.save(settings) },
        )

    override suspend fun savedHub(): HubSettings? = services.hubSettings.load()

    override fun clientFor(settings: HubSettings): HubClient = HubClient(session(settings), services.engine)

    override fun sessionFor(settings: HubSettings): Session = session(settings)

    override val browser: LoginBrowser get() = services.browser

    override suspend fun startPush(client: HubClient) {
        if (services.store.read(PUSH_OFF) == null) {
            UnifiedPushChannel(activity).register(vapidKey(client))
        }
    }

    override suspend fun pushOn(): Boolean =
        services.store.read(PUSH_OFF) == null &&
            activity.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

    override suspend fun setPush(
        client: HubClient,
        on: Boolean,
    ): Boolean {
        if (on) {
            services.store.delete(PUSH_OFF)
            startPush(client)
        } else {
            services.store.write(PUSH_OFF, "1")
            UnifiedPushChannel(activity).unregister()
        }
        return pushOn()
    }

    override suspend fun putCookie(
        hub: String,
        session: HubSession?,
    ) {
        putWebCookie(hub, session)
    }

    override val nowMs: () -> Long = System::currentTimeMillis

    override val platformVersion: Int = Build.VERSION.SDK_INT

    override fun openInBrowser(url: String) {
        CustomTabsIntent.Builder().build().launchUrl(activity, url.toUri())
    }

    override fun deviceName(): String = Build.MODEL

    private fun session(settings: HubSettings): Session = services.session(settings)
}
