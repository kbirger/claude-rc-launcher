package io.github.kbirger.clauderc.request

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Reads the members of one JSON object with the types that the Go structs have. A key that the struct does not have is
 * refused, as Go's DisallowUnknownFields does. A missing member, a null or a wrong type is refused too: Go would read
 * them as zero values, and the request would then fail the canonical check.
 */
internal class Fields(
    private val members: JsonObject,
    private val label: String,
) {
    fun allowOnly(keys: Set<String>) {
        val unknown = members.keys.firstOrNull { it !in keys }
        if (unknown != null) {
            throw RequestRefused("unknown field \"$unknown\" in $label")
        }
    }

    fun string(key: String): String = primitive(key, isString = true).content

    fun optionalString(key: String): String? = if (key in members) string(key) else null

    fun long(key: String): Long = primitive(key, isString = false).content.toLongOrNull() ?: wrongType(key)

    fun strings(key: String): List<String> {
        val items = members[key] as? JsonArray ?: wrongType(key)
        return items.map { item -> (item as? JsonPrimitive)?.takeIf { it.isString }?.content ?: wrongType(key) }
    }

    fun objectOf(
        key: String,
        label: String,
    ): Fields = Fields(members[key] as? JsonObject ?: wrongType(key), label)

    fun optionalObject(
        key: String,
        label: String,
    ): Fields? = if (key in members) objectOf(key, label) else null

    // A JSON null is a primitive that is not a string, and its content "null" is not a number, so it is refused.
    private fun primitive(
        key: String,
        isString: Boolean,
    ): JsonPrimitive {
        val element: JsonElement? = members[key]
        return (element as? JsonPrimitive)?.takeIf { it.isString == isString } ?: wrongType(key)
    }

    private fun wrongType(key: String): Nothing =
        throw RequestRefused("field \"$key\" of $label is missing or has the wrong type")
}
