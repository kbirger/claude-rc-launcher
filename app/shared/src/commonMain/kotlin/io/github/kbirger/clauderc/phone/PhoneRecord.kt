package io.github.kbirger.clauderc.phone

import io.github.kbirger.clauderc.platform.SecureStore

private const val NAME = "phoneName"
private const val SLOT_ID = "slotId"
private const val PENDING_ID = "pendingSlotId"

/** What the app remembers about its own place in the vault: its name, its slot, and a slot that waits for a confirm. */
class PhoneRecord(
    private val store: SecureStore,
) {
    suspend fun name(): String? = store.read(NAME)

    /** The id of the phone's vault slot, once the owner confirmed it. */
    suspend fun slotId(): String? = store.read(SLOT_ID)

    suspend fun pendingId(): String? = store.read(PENDING_ID)

    suspend fun savePending(
        id: String,
        name: String,
    ) {
        store.write(NAME, name)
        store.write(PENDING_ID, id)
    }

    suspend fun saveSlot(id: String) {
        store.write(SLOT_ID, id)
        store.delete(PENDING_ID)
    }

    /** Forgets the slot, after a rotation removed it or the keys were gone. */
    suspend fun forgetSlot() {
        store.delete(SLOT_ID)
        store.delete(PENDING_ID)
    }
}
