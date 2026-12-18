package io.github.kbirger.clauderc.crypto

// Android Keystore (and iOS) return an ECDSA signature in DER: SEQUENCE { INTEGER r, INTEGER s }. A JWS with ES256
// carries r and s as two 32-byte big-endian numbers instead (RFC 7518, section 3.4). An INTEGER in DER is signed and
// minimal, so it can be shorter than 32 bytes, or 33 bytes with a leading zero when its high bit is set.

/** The length of r and of s for P-256. */
const val P256_COORDINATE_BYTES = 32

private const val SEQUENCE_TAG = 0x30
private const val INTEGER_TAG = 0x02
private const val LONG_LENGTH_ONE_BYTE = 0x81
private const val BYTE_MASK = 0xff

/** The 64-byte `r || s` form of a DER ECDSA signature over P-256. Throws [IllegalArgumentException] on bad DER. */
fun derToRaw(der: ByteArray): ByteArray {
    val reader = DerReader(der)
    reader.expect(SEQUENCE_TAG)
    require(reader.length() == reader.remaining()) { "the DER sequence length does not match" }
    val first = reader.integer()
    val second = reader.integer()
    require(reader.remaining() == 0) { "bytes after the DER signature" }
    return fixedLength(first, P256_COORDINATE_BYTES) + fixedLength(second, P256_COORDINATE_BYTES)
}

/**
 * The unsigned big-endian number in [bytes] as exactly [size] bytes: leading zeros dropped or added. Throws when the
 * number needs more than [size] bytes.
 */
fun fixedLength(
    bytes: ByteArray,
    size: Int,
): ByteArray {
    val significant = bytes.dropWhile { it.toInt() == 0 }.toByteArray()
    require(significant.size <= size) { "the number is longer than $size bytes" }
    return ByteArray(size - significant.size) + significant
}

private class DerReader(
    private val bytes: ByteArray,
) {
    private var position = 0

    fun remaining(): Int = bytes.size - position

    fun expect(tag: Int) {
        require(next() == tag) { "unexpected DER tag" }
    }

    /** A length in the short form, or the long form with one length byte (a signature is never longer). */
    fun length(): Int {
        val first = next()
        return if (first == LONG_LENGTH_ONE_BYTE) next() else first.also { require(it < LONG_LENGTH_ONE_BYTE) }
    }

    fun integer(): ByteArray {
        expect(INTEGER_TAG)
        val size = length()
        require(size in 1..remaining()) { "bad DER integer length" }
        val value = bytes.copyOfRange(position, position + size)
        position += size
        require(value[0].toInt() and SIGN_BIT == 0) { "a negative DER integer" }
        return value
    }

    private fun next(): Int {
        require(position < bytes.size) { "the DER signature is cut short" }
        return bytes[position++].toInt() and BYTE_MASK
    }
}

private const val SIGN_BIT = 0x80
