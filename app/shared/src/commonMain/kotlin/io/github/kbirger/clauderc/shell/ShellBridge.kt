package io.github.kbirger.clauderc.shell

import io.github.kbirger.clauderc.auth.LoginNeeded
import kotlinx.io.IOException
import kotlinx.serialization.json.JsonElement

/** What the app does for each message of the page. No answer holds a secret or a signature. */
interface ShellActions : SessionActions {
    suspend fun hello(): JsonElement

    suspend fun phone(): JsonElement

    /**
     * Loads request [requestId] of [kind] (ssh, sudo or device-change) itself, shows the native prompt, and signs.
     * Answers done, denied or failed.
     */
    suspend fun approve(
        kind: String,
        requestId: String,
    ): String

    suspend fun deny(
        kind: String,
        requestId: String,
    ): String

    /**
     * Tests SSH target [targetId] from [node] with the phone's slot, after the native prompt over the target that the
     * app read from the hub. Answers `{result, error?}`: passed, failed or denied.
     */
    suspend fun sshTest(
        targetId: String,
        node: String,
    ): JsonElement

    /** Answers done, cancelled or failed. */
    suspend fun join(): String

    suspend fun leave(): String

    /** Answers the state of the notifications after the change. */
    suspend fun push(on: Boolean): Boolean

    /** Adds this phone as a sudo device. Answers `{changeId, fingerprint}`, the short fingerprint to compare. */
    suspend fun sudoEnroll(name: String?): JsonElement

    /** Opens hub page [path] in a browser tab for a step. Answers done, cancelled or failed. */
    suspend fun browserStep(path: String): String
}

/** The messages about the hub session. */
interface SessionActions {
    /** Renews the hub session when it ends soon, and puts it into the web view's cookie. */
    suspend fun webSession()

    suspend fun logout()
}

/**
 * The bridge between the web view and [actions]. Only the hub's own pages get an answer: the web view gives the bridge
 * to the hub's origin only, and the bridge checks the origin and the main frame again.
 */
class ShellBridge(
    hub: String,
    private val actions: ShellActions,
) {
    private val origin = originOf(hub)

    /** The answer to [text] from a page of [sourceOrigin], or null for a message that gets none. */
    suspend fun answer(
        text: String,
        sourceOrigin: String,
        mainFrame: Boolean,
    ): String? {
        val fromHub = sourceOrigin == origin && mainFrame
        return parseBridgeCall(text)?.takeIf { fromHub }?.let { answerOf(it) }
    }

    private suspend fun answerOf(call: BridgeCall): String =
        try {
            bridgeAnswer(call.id, call.sendTo(actions))
        } catch (ended: LoginNeeded) {
            bridgeError(call.id, ended.message.orEmpty())
        } catch (failure: IllegalStateException) {
            bridgeError(call.id, failure.message.orEmpty())
        } catch (offline: IOException) {
            bridgeError(call.id, "The hub cannot be reached: ${offline.message.orEmpty()}")
        }
}
