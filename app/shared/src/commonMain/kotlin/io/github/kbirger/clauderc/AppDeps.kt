package io.github.kbirger.clauderc

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.auth.HubSession
import io.github.kbirger.clauderc.auth.Session
import io.github.kbirger.clauderc.phone.PhoneRecord
import io.github.kbirger.clauderc.platform.DeviceKeys
import io.github.kbirger.clauderc.platform.LoginBrowser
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

    /** The one login of [settings] in this process. */
    fun sessionFor(settings: HubSettings): Session

    /** The browser tab of the login and the passkey steps. */
    val browser: LoginBrowser

    /** Registers for push with the hub's VAPID key, unless the owner turned it off. The endpoint goes to the hub. */
    suspend fun startPush(client: HubClient)

    /** Whether the phone shows the hub's notifications: Android allows them and the owner did not turn them off. */
    suspend fun pushOn(): Boolean

    /** Turns the notifications on or off. Answers the state after the change. */
    suspend fun setPush(
        client: HubClient,
        on: Boolean,
    ): Boolean

    /** Puts [session] into the web view's cookie for [hub], or removes the hub's cookies for null. */
    suspend fun putCookie(
        hub: String,
        session: HubSession?,
    )

    /** The time now, in milliseconds since 1970. */
    val nowMs: () -> Long

    /** The Android API level, for the bridge's hello. */
    val platformVersion: Int

    /** Opens a page of another site in the system browser. */
    fun openInBrowser(url: String)

    /** The default name of the phone: its model. */
    fun deviceName(): String
}
