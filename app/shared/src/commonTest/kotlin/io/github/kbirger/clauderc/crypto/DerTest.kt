package io.github.kbirger.clauderc.crypto

import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertFailsWith

private fun bytes(vararg values: Int): ByteArray = ByteArray(values.size) { values[it].toByte() }

private fun filled(
    size: Int,
    value: Int,
): ByteArray = ByteArray(size) { value.toByte() }

private fun integer(value: ByteArray): ByteArray = bytes(0x02, value.size) + value

private fun sequence(vararg parts: ByteArray): ByteArray {
    val body = parts.fold(ByteArray(0)) { all, part -> all + part }
    return bytes(0x30, body.size) + body
}

class DerTest {
    @Test
    fun a32ByteRAndSAreCopied() {
        val der = sequence(integer(filled(32, 0x11)), integer(filled(32, 0x22)))
        assertContentEquals(filled(32, 0x11) + filled(32, 0x22), derToRaw(der))
    }

    @Test
    fun aLongValueLosesItsLeadingZero() {
        val high = filled(32, 0x81)
        val der = sequence(integer(bytes(0x00) + high), integer(bytes(0x00) + high))
        assertContentEquals(high + high, derToRaw(der))
    }

    @Test
    fun aShortValueIsPaddedWithZeros() {
        val der = sequence(integer(filled(31, 0x33)), integer(bytes(0x05)))
        assertContentEquals(bytes(0x00) + filled(31, 0x33) + filled(31, 0x00) + bytes(0x05), derToRaw(der))
    }

    @Test
    fun theOneByteLongFormOfTheSequenceLengthIsRead() {
        val body = integer(bytes(0x00) + filled(32, 0x81)) + integer(bytes(0x00) + filled(32, 0x82))
        val der = bytes(0x30, 0x81, body.size) + body
        assertContentEquals(filled(32, 0x81) + filled(32, 0x82), derToRaw(der))
    }

    @Test
    fun badDerIsRefused() {
        val good = sequence(integer(filled(32, 0x11)), integer(filled(32, 0x22)))
        assertFailsWith<IllegalArgumentException> { derToRaw(good.copyOf(good.size - 1)) }
        assertFailsWith<IllegalArgumentException> { derToRaw(good + bytes(0x00)) }
        assertFailsWith<IllegalArgumentException> { derToRaw(sequence(integer(filled(33, 0x11)), integer(bytes(1)))) }
        assertFailsWith<IllegalArgumentException> { derToRaw(sequence(integer(bytes(0x80)), integer(bytes(1)))) }
        assertFailsWith<IllegalArgumentException> { derToRaw(bytes(0x31, 0x00)) }
    }

    @Test
    fun fixedLengthDropsAndAddsLeadingZeros() {
        assertContentEquals(bytes(0, 0, 7), fixedLength(bytes(7), 3))
        assertContentEquals(bytes(0, 1, 2), fixedLength(bytes(0, 0, 0, 1, 2), 3))
        assertFailsWith<IllegalArgumentException> { fixedLength(bytes(1, 2, 3, 4), 3) }
    }
}
