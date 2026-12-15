package io.github.kbirger.clauderc.request

// The canonical JSON of the Go helper (elevate/internal/request/canonical.go): the output of Go's encoding/json with
// HTML escaping off and no spaces. A string escapes `"` and `\`, writes \b, \f, \n, \r and \t short, every other
// control character as \u00XX in lower case hex, and U+2028 and U+2029 as   and  . "<", ">" and "&" stay.

private val SHORT_ESCAPES =
    mapOf(
        '"' to "\\\"",
        '\\' to "\\\\",
        '\b' to "\\b",
        '\u000c' to "\\f",
        '\n' to "\\n",
        '\r' to "\\r",
        '\t' to "\\t",
    )

private const val LAST_CONTROL = 0x1f
private const val LINE_SEPARATOR = ' '
private const val PARAGRAPH_SEPARATOR = ' '

/** The text as a JSON string, quotes included, escaped as Go escapes it. */
internal fun jsonString(text: String): String =
    buildString {
        append('"')
        for (char in text) {
            append(SHORT_ESCAPES[char] ?: escapeOrKeep(char))
        }
        append('"')
    }

private fun escapeOrKeep(char: Char): String =
    if (char.code <= LAST_CONTROL || char == LINE_SEPARATOR || char == PARAGRAPH_SEPARATOR) {
        "\\u" + char.code.toString(HEX).padStart(UNICODE_ESCAPE_DIGITS, '0')
    } else {
        char.toString()
    }

/** A JSON object of members whose values are already JSON. A member with a null value is left out (Go's omitempty). */
internal fun jsonObject(vararg members: Pair<String, String?>): String =
    members
        .filter { (_, value) -> value != null }
        .joinToString(",", "{", "}") { (key, value) -> jsonString(key) + ":" + value }

/** A JSON array of strings. */
internal fun jsonStrings(items: List<String>): String = items.joinToString(",", "[", "]") { jsonString(it) }

internal const val HEX = 16
internal const val UNICODE_ESCAPE_DIGITS = 4
