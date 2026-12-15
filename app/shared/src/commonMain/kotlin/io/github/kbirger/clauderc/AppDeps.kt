package io.github.kbirger.clauderc

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.phone.PhoneRecord
import io.github.kbirger.clauderc.platform.DeviceKeys
import io.github.kbirger.clauderc.screens.ConnectSteps
import io.github.kbirger.clauderc.settings.HubSettings

/** What the screens need from the platform. Android gives it in MainActivity; iOS will give its own. */
interface AppDeps {
    val keys: DeviceKeys
    val phone: PhoneRecord
    val connectSteps: ConnectSteps

    /** The hub that the app is set up with, or null before Connect. */
    suspend fun savedHub(): HubSettings?

    fun clientFor(settings: HubSettings): HubClient

    /** Registers for push with the hub's VAPID key. The endpoint goes to the hub when it arrives. */
    suspend fun startPush(client: HubClient)

    /** Whether the owner lets the app show notifications. */
    fun notificationsAllowed(): Boolean

    /** Shows a sample notification, so the owner sees that notifications reach this phone. */
    fun showTestNotification()

    /** Opens a page of the hub's web UI in a Custom Tab. The app has no web view. */
    fun openInBrowser(url: String)

    /** The default name of the phone: its model. */
    fun deviceName(): String
}
