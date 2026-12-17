package io.github.kbirger.clauderc.crypto

/** [size] bytes from the platform's secure random source. */
expect fun secureRandomBytes(size: Int): ByteArray
