package io.github.kbirger.clauderc.screens

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.auth.LoginNeeded
import io.github.kbirger.clauderc.phone.PhoneRecord
import io.github.kbirger.clauderc.platform.DeviceKeys
import io.github.kbirger.clauderc.platform.KeyPrompt
import io.github.kbirger.clauderc.platform.KeysGone
import io.github.kbirger.clauderc.ssh.Approval
import io.github.kbirger.clauderc.ssh.DeviceUnlock
import io.github.kbirger.clauderc.ssh.SshGrant
import io.github.kbirger.clauderc.ssh.approveGrant
import io.github.kbirger.clauderc.ssh.pendingGrants
import io.github.kbirger.clauderc.ssh.unlockInfo
import io.github.kbirger.clauderc.unexpectedMessage
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.io.IOException

/** The note of the SSH approve sheet: the phone opens the vault, and the hub picks the key (the vault model). */
const val HUB_PICKS_THE_KEY = "Approving opens the hub's vault. The hub decides which key the session gets."

/** What the Requests screen shows. */
sealed interface RequestsState {
    data object Loading : RequestsState

    data class Loaded(
        val grants: List<SshGrant>,
    ) : RequestsState

    data class Failed(
        val message: String,
    ) : RequestsState

    /** The login ended and could not be renewed: the screen offers to log in again. */
    data object LoginNeeded : RequestsState
}

/** The answer of the SSH approve sheet. */
sealed interface ApproveResult {
    data object Approved : ApproveResult

    data object KeysGone : ApproveResult

    /** The phone has no slot in the vault: it was never confirmed, or a rotation removed it. */
    data object NoSlot : ApproveResult

    data class Failed(
        val message: String,
    ) : ApproveResult
}

/** The SSH grants that wait for the owner, and their approval with the phone's slot. */
class RequestsModel(
    private val client: HubClient,
    private val keys: DeviceKeys,
    private val phone: PhoneRecord,
) {
    private val current = MutableStateFlow<RequestsState>(RequestsState.Loading)
    val state: StateFlow<RequestsState> = current.asStateFlow()

    /** Shows [problem] in place of the list, for a failure that the steps do not expect. */
    fun showFailure(problem: String) {
        current.value = RequestsState.Failed(problem)
    }

    /** Reads the waiting grants. The screen calls it every [POLL_MILLIS] while it is open. */
    suspend fun refresh() {
        current.value =
            try {
                RequestsState.Loaded(pendingGrants(client))
            } catch (ignoredEnded: LoginNeeded) {
                RequestsState.LoginNeeded
            } catch (failure: IllegalStateException) {
                RequestsState.Failed(failure.message.orEmpty())
            } catch (offline: IOException) {
                RequestsState.Failed(offline.message.orEmpty())
            } catch (unreadable: IllegalArgumentException) {
                // An answer the app cannot read, such as a hub of another version, must not stop the app.
                RequestsState.Failed(unexpectedMessage(unreadable))
            }
    }

    /** Approves [grant] for [minutes] after the owner confirms [prompt], which unseals the slot secret. */
    suspend fun approve(
        grant: SshGrant,
        minutes: Int,
        prompt: KeyPrompt,
    ): ApproveResult {
        val slotId = phone.slotId() ?: return ApproveResult.NoSlot
        return try {
            val secret = keys.slotSecret(prompt)
            try {
                approveGrant(client, grant, Approval(DeviceUnlock(slotId, secret), minutes))
            } finally {
                secret.fill(0)
            }
            refresh()
            ApproveResult.Approved
        } catch (ignoredGone: KeysGone) {
            ApproveResult.KeysGone
        } catch (failure: IllegalStateException) {
            ApproveResult.Failed(failure.message.orEmpty())
        } catch (offline: IOException) {
            ApproveResult.Failed(offline.message.orEmpty())
        }
    }
}

/** What the app finds at each start (decision 14). */
enum class PhoneCheck {
    /** The phone has no slot yet: it shows Set up this phone. */
    NotJoined,

    Ok,

    /** A rotation or a recovery removed the slot. The app offers to join again. */
    SlotGone,

    /** Android wiped the keys (the screen lock was removed): "This phone's keys are gone". */
    KeysGone,
}

/**
 * The slot that waited for a confirm, when the owner confirmed it while the app was closed or offline. The pending id
 * becomes the slot's id on the hub.
 */
private suspend fun adoptConfirmed(
    client: HubClient,
    phone: PhoneRecord,
): String? {
    val pendingId = phone.pendingId() ?: return null
    return pendingId.takeIf { id -> unlockInfo(client).slots.any { it.id == id } }?.also { phone.saveSlot(it) }
}

/** The phone's slot: the saved one, or a confirmed slot that the phone still had as pending. */
private suspend fun joinedSlotId(
    client: HubClient,
    phone: PhoneRecord,
): String? = phone.slotId() ?: adoptConfirmed(client, phone)

/** Checks that the phone's keys are there and that its slot is still in the vault. */
suspend fun checkPhone(
    client: HubClient,
    keys: DeviceKeys,
    phone: PhoneRecord,
): PhoneCheck {
    val slotId = joinedSlotId(client, phone) ?: return PhoneCheck.NotJoined
    val wiped =
        try {
            keys.publicKey() == null
        } catch (ignoredGone: KeysGone) {
            true
        }
    return when {
        wiped -> PhoneCheck.KeysGone
        unlockInfo(client).slots.none { it.id == slotId } -> PhoneCheck.SlotGone
        else -> PhoneCheck.Ok
    }
}
