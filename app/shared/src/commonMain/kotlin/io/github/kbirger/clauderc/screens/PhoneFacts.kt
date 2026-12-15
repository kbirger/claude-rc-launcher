package io.github.kbirger.clauderc.screens

import io.github.kbirger.clauderc.AppDeps
import io.github.kbirger.clauderc.device.fingerprint
import io.github.kbirger.clauderc.device.shortFingerprint

/** What This phone shows. */
data class PhoneFacts(
    val name: String?,
    val shortFingerprint: String?,
    val slotId: String?,
)

/** The facts of this phone, from its record and its keys. */
suspend fun phoneFacts(deps: AppDeps): PhoneFacts =
    PhoneFacts(
        name = deps.phone.name(),
        shortFingerprint = runCatching { deps.keys.publicKey() }.getOrNull()?.let { shortFingerprint(fingerprint(it)) },
        slotId = deps.phone.slotId(),
    )
