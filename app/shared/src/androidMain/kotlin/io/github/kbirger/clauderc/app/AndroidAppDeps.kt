package io.github.kbirger.clauderc.app

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.browser.customtabs.CustomTabsIntent
import androidx.fragment.app.FragmentActivity
import io.github.kbirger.clauderc.AppDeps
import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.api.fetchHubConfig
import io.github.kbirger.clauderc.auth.AppAuthLoginBrowser
import io.github.kbirger.clauderc.auth.Session
import io.github.kbirger.clauderc.keys.BiometricKeyUnlocker
import io.github.kbirger.clauderc.keys.KeystoreDeviceKeys
import io.github.kbirger.clauderc.phone.PhoneRecord
import io.github.kbirger.clauderc.platform.DeviceKeys
import io.github.kbirger.clauderc.push.PushNote
import io.github.kbirger.clauderc.push.UnifiedPushChannel
import io.github.kbirger.clauderc.push.showNote
import io.github.kbirger.clauderc.push.vapidKey
import io.github.kbirger.clauderc.screens.ConnectSteps
import io.github.kbirger.clauderc.settings.HubSettings

private const val KEYS_FILE = "clauderc-keys"

/** The Android parts of the screens. [launchLogin] starts AppAuth's intent and gives back the result's data. */
class AndroidAppDeps(
    private val activity: FragmentActivity,
    launchLogin: suspend (Intent) -> Intent?,
) : AppDeps {
    private val services = AppServices.of(activity)
    private val browser = AppAuthLoginBrowser(activity, launchLogin)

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

    override suspend fun startPush(client: HubClient) {
        UnifiedPushChannel(activity).register(vapidKey(client))
    }

    override fun notificationsAllowed(): Boolean =
        activity.getSystemService(NotificationManager::class.java).areNotificationsEnabled()

    override fun showTestNotification() {
        showNote(
            activity,
            PushNote.Show("test", "Test notification", "Notifications from the hub reach this phone.", null),
        )
    }

    override fun openInBrowser(url: String) {
        CustomTabsIntent.Builder().build().launchUrl(activity, Uri.parse(url))
    }

    override fun deviceName(): String = Build.MODEL

    private fun session(settings: HubSettings): Session = Session(settings.hub, settings.login, browser, services.store)
}
