package io.github.kbirger.clauderc.shell

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.auth.HubSession
import io.github.kbirger.clauderc.auth.LoginNeeded
import io.github.kbirger.clauderc.auth.Session
import io.github.kbirger.clauderc.phone.PhoneRecord
import io.github.kbirger.clauderc.platform.AppLink
import io.github.kbirger.clauderc.platform.DeviceKeys
import io.github.kbirger.clauderc.platform.KeyPrompt
import io.github.kbirger.clauderc.platform.KeyUseCancelled
import io.github.kbirger.clauderc.platform.KeysGone
import io.github.kbirger.clauderc.platform.LoginBrowser
import io.github.kbirger.clauderc.platform.LoginCancelled
import io.github.kbirger.clauderc.push.PushRequest
import io.github.kbirger.clauderc.push.deny
import io.github.kbirger.clauderc.ssh.Approval
import io.github.kbirger.clauderc.ssh.DeviceUnlock
import io.github.kbirger.clauderc.ssh.SshGrant
import io.github.kbirger.clauderc.ssh.approveGrant
import io.github.kbirger.clauderc.ssh.pendingGrants
import io.github.kbirger.clauderc.ssh.unlockInfo
import io.github.kbirger.clauderc.sudo.SudoSigner
import io.github.kbirger.clauderc.sudo.SudoStatus
import io.github.kbirger.clauderc.sudo.TicketRoute
import io.github.kbirger.clauderc.text.visible
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The hub's parts of the shell: its API, the login, and the phone's keys and record. */
class ShellParts(
    val client: HubClient,
    val session: Session,
    val keys: DeviceKeys,
    val phone: PhoneRecord,
    val browser: LoginBrowser,
)

/** What only the platform or the screen can do for the shell. */
interface ShellPlatform {
    /** Puts [session] into the web view's cookie for [hub], or removes the cookie for null. */
    suspend fun putCookie(
        hub: String,
        session: HubSession?,
    )

    suspend fun pushOn(): Boolean

    /** Turns the notifications on or off. Answers the state after the change. */
    suspend fun setPush(on: Boolean): Boolean

    fun androidVersion(): Int

    /** The name of the phone, for a new sudo device. */
    fun deviceName(): String

    /** The time now, in seconds since 1970. */
    fun nowSeconds(): Long

    /** Shows the native join of the vault over the web view. Answers done, cancelled or failed. */
    suspend fun join(): String

    /** The login ended for good: the app shows "log in again". */
    fun loginNeeded()
}

/** How long the session must still last when the web view asks for it. */
private const val MIN_LEFT_MS = 5 * 60_000L

private const val DONE = "done"
private const val FAILED = "failed"
private const val CANCELLED = "cancelled"
private const val STEP_LINK_PATH = "/step"

/** The title of a grant, with the hub's hidden characters shown as escapes. */
fun grantTitle(grant: SshGrant): String =
    if (grant.maintenance) {
        "Maintenance of ${visible(grant.targetId)} from ${visible(grant.nodeName)}"
    } else {
        "SSH to ${visible(grant.targetId)} from ${visible(grant.nodeName)}"
    }

/** The approval prompt over what the app read from the hub itself (spec 2026-12-16, decision 5). */
internal fun approvePrompt(grant: SshGrant): KeyPrompt {
    val time = if (grant.maintenance) null else "${grant.minutes} minutes"
    val origin = if (grant.connect) "Started by an SSH connection." else null
    return KeyPrompt(grantTitle(grant), listOfNotNull(time, origin, grant.reason?.let(::visible)).joinToString(" · "))
}

/** The shell's answers, with the phase 4 parts: the keys, the join, push and the hub's API. */
class AppShellActions(
    hub: String,
    private val parts: ShellParts,
    private val platform: ShellPlatform,
) : ShellActions,
    SessionActions by AppSessionActions(hub, parts.session, platform) {
    private val sudo = SudoSigner(parts.client, parts.keys, platform::nowSeconds)

    override suspend fun hello(): JsonElement =
        buildJsonObject {
            put("version", BRIDGE_VERSION)
            put("key", keyStoreOf(parts.keys) != "none")
            put("push", platform.pushOn())
            put("android", platform.androidVersion())
        }

    override suspend fun phone(): JsonElement =
        buildJsonObject {
            put("joined", parts.phone.slotId() != null)
            put("push", platform.pushOn())
            put("keyStore", keyStoreOf(parts.keys))
            val sudo = sudoStatusOf(sudo)
            put("sudoSigner", sudo?.enrolled == true)
            sudo?.let { put("sudoPending", it.pendingAdd) }
            sudo?.kid?.let { put("kid", it) }
        }

    override suspend fun approve(
        kind: String,
        requestId: String,
    ): String =
        when (kind) {
            SSH -> approveSsh(requestId)
            SUDO -> sudo.approve(TicketRoute.Request, requestId)
            DEVICE_CHANGE -> sudo.approve(TicketRoute.Change, requestId)
            else -> error("This app does not approve $kind requests")
        }

    private suspend fun approveSsh(requestId: String): String {
        val slotId = parts.phone.slotId() ?: error("This phone has not joined the vault")
        val grant =
            pendingGrants(parts.client).firstOrNull { it.id == requestId } ?: error("This request no longer waits")
        val secret =
            try {
                parts.keys.slotSecret(approvePrompt(grant))
            } catch (ignoredCancel: KeyUseCancelled) {
                return "denied"
            }
        try {
            approveGrant(parts.client, grant, Approval(DeviceUnlock(slotId, secret), grant.minutes))
        } finally {
            secret.fill(0)
        }
        return DONE
    }

    override suspend fun deny(
        kind: String,
        requestId: String,
    ): String {
        deny(parts.client, pushRequestOf(kind, requestId))
        return DONE
    }

    override suspend fun sudoEnroll(name: String?): JsonElement {
        val enrolled = sudo.enroll(name?.takeIf { it.isNotBlank() } ?: platform.deviceName())
        return buildJsonObject {
            put("changeId", enrolled.changeId)
            put("fingerprint", enrolled.shortFingerprint)
        }
    }

    override suspend fun join(): String = platform.join()

    /** Removing a slot needs another unlock method, so it runs on SSH access in a browser tab. */
    override suspend fun leave(): String {
        val slotId = parts.phone.slotId() ?: return DONE
        browserStep("/settings/ssh")
        val left = unlockInfo(parts.client).slots.none { it.id == slotId }
        if (left) {
            parts.keys.remove()
            parts.phone.forgetSlot()
        }
        return if (left) DONE else CANCELLED
    }

    override suspend fun push(on: Boolean): Boolean = platform.setPush(on)

    override suspend fun browserStep(path: String): String {
        val issued = parts.client.post("/browser-step", buildJsonObject { put("path", path) }) as? JsonObject
        val url = (issued?.get("url") as? JsonPrimitive)?.content ?: error("The hub gave no link for the step")
        val link =
            try {
                parts.browser.open(url)
            } catch (ignoredClosed: LoginCancelled) {
                return CANCELLED
            }
        return stepResult(link)
    }
}

/** The result that the step page gave in [link]. */
private fun stepResult(link: AppLink): String {
    val result = link.query["result"]?.takeIf { link.path == STEP_LINK_PATH }
    return result?.takeIf { it in setOf(DONE, CANCELLED, FAILED) } ?: FAILED
}

/** Where [keys] live: strongbox, tee, or none. */
private suspend fun keyStoreOf(keys: DeviceKeys): String =
    try {
        keys.info()?.let { if (it.strongBox) "strongbox" else "tee" } ?: "none"
    } catch (ignoredGone: KeysGone) {
        "none"
    }

private const val SSH = "ssh"
private const val SUDO = "sudo"
private const val DEVICE_CHANGE = "device-change"

/** The request of a deny by its [kind]. */
private fun pushRequestOf(
    kind: String,
    id: String,
): PushRequest =
    when (kind) {
        SSH -> PushRequest.SshGrant(id)
        SUDO -> PushRequest.SudoRequest(id)
        DEVICE_CHANGE -> PushRequest.DeviceChange(id)
        else -> error("This app does not deny $kind requests")
    }

/** This phone as a sudo signer, or null when the hub has no sudo devices (an older hub, or no sudo set up). */
private suspend fun sudoStatusOf(sudo: SudoSigner): SudoStatus? =
    try {
        sudo.status()
    } catch (ignoredNoSudo: IllegalStateException) {
        null
    }

/** The hub session of the web view: renewal into the cookie, and the logout. */
private class AppSessionActions(
    private val hub: String,
    private val session: Session,
    private val platform: ShellPlatform,
) : SessionActions {
    override suspend fun webSession() {
        val fresh =
            try {
                session.freshSession(MIN_LEFT_MS)
            } catch (ended: LoginNeeded) {
                platform.loginNeeded()
                throw ended
            }
        platform.putCookie(hub, fresh)
    }

    override suspend fun logout() {
        session.logOut()
        platform.putCookie(hub, null)
        platform.loginNeeded()
    }
}
