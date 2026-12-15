package io.github.kbirger.clauderc.text

// A command in a request can hold line breaks, control characters and bidi marks that would make the approve sheet
// show something else than what the device signs (the request vectors hold such commands). visible() writes each of
// them as an escape. A backslash is doubled, so an escape cannot be faked with the characters `\` and `n`.

private val NAMED_ESCAPES =
    mapOf(
        '\\' to "\\\\",
        '\n' to "\\n",
        '\r' to "\\r",
        '\t' to "\\t",
    )

private val HIDDEN_RANGES =
    listOf(
        '\u0000'..'\u001f', // C0 controls
        '\u007f'..'\u009f', // DEL and C1 controls
        '\u061c'..'\u061c', // Arabic letter mark
        '\u200b'..'\u200f', // zero width space, joiners, LRM, RLM
        '\u2028'..'\u202e', // line and paragraph separators, bidi embeddings and overrides
        '\u2060'..'\u2069', // word joiner, invisible operators, bidi isolates
        '\ufeff'..'\ufeff', // zero width no-break space
    )

/** The text with every control character, invisible format character and bidi mark written as an escape. */
fun visible(text: String): String =
    buildString {
        for (char in text) {
            append(NAMED_ESCAPES[char] ?: escapeHidden(char))
        }
    }

private fun escapeHidden(char: Char): String =
    if (HIDDEN_RANGES.any { char in it }) {
        "\\u" + char.code.toString(HEX).padStart(ESCAPE_DIGITS, '0')
    } else {
        char.toString()
    }

private const val HEX = 16
private const val ESCAPE_DIGITS = 4
