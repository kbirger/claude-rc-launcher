package io.github.kbirger.clauderc.text

import kotlin.test.Test
import kotlin.test.assertEquals

class VisibleTest {
    @Test
    fun aBidiOverrideShowsAsAnEscape() {
        assertEquals("a\\u202eb", visible("a‮b"))
        assertEquals("\\u2066x\\u2069", visible("⁦x⁩"))
        assertEquals("\\u200f\\u061c", visible("‏؜"))
    }

    @Test
    fun lineBreaksAndControlCharactersShowAsEscapes() {
        assertEquals("a\\nb", visible("a\nb"))
        assertEquals("a\\r\\tb", visible("a\r\tb"))
        assertEquals("\\u0000\\u001b[31m\\u007f\\u0085", visible("\u0000\u001b[31m\u007f\u0085"))
        assertEquals("a\\u2028b\\u2029c", visible("a b c"))
    }

    @Test
    fun aBackslashIsDoubledSoNoEscapeCanBeFaked() {
        assertEquals("a\\\\nb", visible("a\\nb"))
    }

    @Test
    fun plainTextAndOtherScriptsStayAsTheyAre() {
        assertEquals("</code><h1>x</h1> é Café 日本 🙂", visible("</code><h1>x</h1> é Café 日本 🙂"))
    }
}
