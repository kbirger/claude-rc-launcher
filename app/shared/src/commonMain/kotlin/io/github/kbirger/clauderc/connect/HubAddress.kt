package io.github.kbirger.clauderc.connect

/** The result of reading a typed or scanned hub address. */
sealed interface HubAddress {
    /** An https origin, such as `https://rc.example.com`, with no path and no trailing slash. */
    data class Valid(
        val origin: String,
    ) : HubAddress

    data class Invalid(
        val reason: String,
    ) : HubAddress
}

private val HOST_RE = Regex("^[A-Za-z0-9.-]+(:[0-9]{1,5})?$")

/**
 * Reads the hub address that the owner typed or scanned from the web's Phone app page. A bare host gets `https://`.
 * Only https is accepted, because the app sends tokens and secrets to the hub.
 */
fun parseHubAddress(text: String): HubAddress {
    val trimmed = text.trim().trimEnd('/')
    val host = trimmed.removePrefix("https://")
    return when {
        trimmed.isEmpty() -> HubAddress.Invalid("Type the hub address.")
        trimmed.startsWith("http://") -> HubAddress.Invalid("The hub address must start with https://.")
        !HOST_RE.matches(host) -> HubAddress.Invalid("This is not a hub address.")
        else -> HubAddress.Valid("https://$host")
    }
}
