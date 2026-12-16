package io.github.kbirger.clauderc.screens

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.api.HubRefused
import io.github.kbirger.clauderc.phone.PhoneRecord
import io.github.kbirger.clauderc.platform.DeviceKeys
import io.github.kbirger.clauderc.platform.KeyPrompt
import io.github.kbirger.clauderc.platform.KeysGone
import io.github.kbirger.clauderc.ssh.PendingSlot
import io.github.kbirger.clauderc.ssh.UnlockInfo
import io.github.kbirger.clauderc.ssh.pendPhone
import io.github.kbirger.clauderc.ssh.sshStatus
import io.github.kbirger.clauderc.ssh.unlockInfo
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.io.IOException

/** The text of a hub that is still on `keys.json` (vault version 1), as the hub says it too. */
const val MOVE_KEYS_FIRST = "Move the keys to the vault first"

/** How often the app asks whether the owner confirmed the phone, as the web polls. */
const val POLL_MILLIS = 5_000L

/** The SSH step of Set up this phone. */
sealed interface SetupState {
    data object Checking : SetupState

    /** The app never runs the first SSH setup: the owner sets SSH up on the web first. */
    data object NeedsWebSetup : SetupState

    data object MoveKeysFirst : SetupState

    data object Ready : SetupState

    /** The phone waits for the owner to compare [code] and confirm on the web's Unlock methods card. */
    data class Waiting(
        val code: String,
        val slotId: String,
    ) : SetupState

    data object Joined : SetupState

    /** The 10 minutes passed, or the owner removed the waiting phone. The phone can ask again. */
    data object Expired : SetupState

    data object KeysGone : SetupState

    data class Failed(
        val message: String,
    ) : SetupState
}

/** One poll of the confirm wait: [info] is null when the phone was offline. */
private class Polled(
    val info: UnlockInfo?,
)

/**
 * Makes the phone a slot of the vault: makes the keys (one prompt), pends the slot with the device secret, shows the
 * code, and polls `GET /ssh/unlock` until the slot is there or the wait is over.
 */
class SshSetupModel(
    private val client: HubClient,
    private val keys: DeviceKeys,
    private val phone: PhoneRecord,
) {
    private val current = MutableStateFlow<SetupState>(SetupState.Checking)
    val state: StateFlow<SetupState> = current.asStateFlow()

    /** Shows [problem], for a failure that the steps do not expect. */
    fun showFailure(problem: String) {
        current.value = SetupState.Failed(problem)
    }

    suspend fun check() {
        val status = guarded { sshStatus(client) } ?: return
        current.value =
            when {
                !status.setUp -> SetupState.NeedsWebSetup
                status.vaultVersion < 2 -> SetupState.MoveKeysFirst
                else -> SetupState.Ready
            }
    }

    /** Asks to join the vault as [name], and waits for the owner. */
    suspend fun join(
        name: String,
        prompt: KeyPrompt,
    ) {
        val pending = guarded { pend(name, prompt) } ?: return
        phone.savePending(pending.id, name)
        current.value = SetupState.Waiting(pending.code, pending.id)
        waitForConfirm(pending.id)
    }

    private suspend fun pend(
        name: String,
        prompt: KeyPrompt,
    ): PendingSlot {
        val secret = if (keys.info() == null) keys.create(prompt) else keys.slotSecret(prompt)
        try {
            return pendPhone(client, name, secret)
        } finally {
            secret.fill(0)
        }
    }

    private suspend fun waitForConfirm(id: String) {
        while (current.value is SetupState.Waiting) {
            delay(POLL_MILLIS)
            // The phone drops its network while the owner confirms in the browser; a failed poll only waits longer.
            val polled = guarded { Polled(pollUnlockInfo()) } ?: return
            polled.info?.let { settle(it, id) }
        }
    }

    /** Ends the wait when the hub shows the slot, or when the phone no longer waits there. */
    private suspend fun settle(
        info: UnlockInfo,
        id: String,
    ) {
        if (info.slots.any { it.id == id }) {
            phone.saveSlot(id)
            current.value = SetupState.Joined
        } else if (info.pendingPhones.none { it.id == id }) {
            current.value = SetupState.Expired
        }
    }

    private suspend fun pollUnlockInfo(): UnlockInfo? =
        try {
            unlockInfo(client)
        } catch (ignoredOffline: IOException) {
            null
        }

    /** Runs [step], and turns its failure into the state that the screen shows. */
    private suspend fun <T> guarded(step: suspend () -> T): T? =
        try {
            step()
        } catch (ignoredGone: KeysGone) {
            current.value = SetupState.KeysGone
            null
        } catch (refused: HubRefused) {
            current.value = if (refused.message == MOVE_KEYS_FIRST) SetupState.MoveKeysFirst else failed(refused)
            null
        } catch (other: IllegalStateException) {
            current.value = failed(other)
            null
        } catch (offline: IOException) {
            current.value = failed(offline)
            null
        }

    private fun failed(error: Throwable): SetupState = SetupState.Failed(error.message ?: "Something went wrong")
}
