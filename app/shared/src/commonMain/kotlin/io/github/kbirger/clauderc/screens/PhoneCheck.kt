package io.github.kbirger.clauderc.screens

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.phone.PhoneRecord
import io.github.kbirger.clauderc.platform.DeviceKeys
import io.github.kbirger.clauderc.platform.KeysGone
import io.github.kbirger.clauderc.ssh.unlockInfo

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
