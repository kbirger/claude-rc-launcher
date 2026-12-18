package io.github.kbirger.clauderc.connect

/** The result of reading a typed or scanned hub address. */
sealed interface HubAddress {
    /** An https origin, such as `https://rc.example.com`, with no path and no trailing slash. */
    data class Valid(
        val origin: String,
    ) : HubAddress

    /**
     * A plain `http` address. Only a hub in trusted-network mode on the LAN or Tailscale needs one. The app uses
     * it only after the owner reads [PLAIN_HTTP_WARNING], and talks plain http to this address and no other.
     */
    data class PlainHttp(
        val origin: String,
    ) : HubAddress

    data class Invalid(
        val reason: String,
    ) : HubAddress
}

private val HOST_RE = Regex("^[A-Za-z0-9.-]+(:[0-9]{1,5})?$")

/** What the app shows before it uses a plain `http` hub address. */
const val PLAIN_HTTP_WARNING =
    "This address is not encrypted. Anyone on the network between this phone and the hub can read and change " +
        "what the app sends, the vault unlock included. Use it only on a network you trust, such as your home " +
        "LAN or Tailscale."

/**
 * Reads the hub address that the owner typed or scanned from the web's Phone app page. A bare host gets `https://`.
 * A plain `http://` address is kept apart, because the app sends tokens and secrets to the hub.
 */
fun parseHubAddress(text: String): HubAddress {
    val trimmed = text.trim().trimEnd('/')
    val plain = trimmed.startsWith("http://")
    val host = trimmed.removePrefix("https://").removePrefix("http://")
    return when {
        trimmed.isEmpty() -> HubAddress.Invalid("Type the hub address.")
        !HOST_RE.matches(host) -> HubAddress.Invalid("This is not a hub address.")
        plain -> HubAddress.PlainHttp("http://$host")
        else -> HubAddress.Valid("https://$host")
    }
}
