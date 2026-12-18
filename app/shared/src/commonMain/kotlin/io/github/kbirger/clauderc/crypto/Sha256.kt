package io.github.kbirger.clauderc.crypto

/** The SHA-256 digest of [bytes], from the platform's own crypto library. */
expect fun sha256(bytes: ByteArray): ByteArray
