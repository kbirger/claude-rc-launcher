package io.github.kbirger.clauderc.device

import io.github.kbirger.clauderc.crypto.sha256
import io.github.kbirger.clauderc.request.HEX

private const val SHORT_LENGTH = 16
private const val GROUP_LENGTH = 4

/** The lower case hex SHA-256 of the canonical key. Equal to `fingerprint` in `server/src/sudo/devicekey.ts`. */
fun fingerprint(key: DeviceKey): String =
    sha256(key.canonical().encodeToByteArray()).joinToString("") { byte ->
        (byte.toInt() and BYTE_MASK).toString(HEX).padStart(2, '0')
    }

/** The id of a device: `d-` and the first 16 hex characters of its fingerprint. */
fun deviceId(key: DeviceKey): String = "d-" + fingerprint(key).take(SHORT_LENGTH)

/** The first 16 hex characters of a fingerprint in four groups of four, for people to compare. */
fun shortFingerprint(full: String): String = full.take(SHORT_LENGTH).chunked(GROUP_LENGTH).joinToString(" ")

private const val BYTE_MASK = 0xff
