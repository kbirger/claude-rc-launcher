package io.github.kbirger.clauderc.shell

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import io.ktor.http.URLProtocol
import io.ktor.http.Url

/**
 * Whether [url] opens inside the shell: a page of the hub, over https, or over plain http when the owner chose a plain
 * http hub. Other sites and other schemes (mail, tel, intents) open outside the app. The login and the passkey steps
 * never load here: they run in a browser tab.
 */
fun staysInShell(
    url: String,
    hub: String,
): Boolean {
    val target = runCatching { Url(url) }.getOrNull() ?: return false
    val home = Url(hub)
    return target.host == home.host && target.port == home.port && schemeAllowed(target.protocol, home.protocol)
}

private fun schemeAllowed(
    target: URLProtocol,
    hub: URLProtocol,
): Boolean = target == URLProtocol.HTTPS || (target == URLProtocol.HTTP && hub == URLProtocol.HTTP)

/** What the shell's web view needs from the app. */
class ShellPage(
    val hub: String,
    val bridge: ShellBridge,
    /** Puts the session into the cookie. Runs before the first page loads. */
    val beforeLoad: suspend () -> Unit,
    val openOutside: (String) -> Unit,
)

/**
 * The hub's web UI, full screen (spec 2026-12-16, decision 4). The web UI owns the navigation; Back goes back in the
 * page first. A new [path] (a tapped notification) loads that page. The page reaches the app only through the bridge.
 */
@Composable
expect fun HubShell(
    page: ShellPage,
    path: String,
    modifier: Modifier = Modifier,
)
