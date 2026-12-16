package io.github.kbirger.clauderc.dashboard

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.settings.HubSettings
import io.ktor.http.URLProtocol
import io.ktor.http.Url

/**
 * The hosts whose pages stay in the dashboard tab: the hub, and the identity provider that its web UI logs in with. The
 * app knows only the issuer of the CLI's client, which is on the same provider as the web's in the usual setup.
 */
fun dashboardHosts(settings: HubSettings): Set<String> =
    setOfNotNull(
        Url(settings.hub).host,
        (settings.login as? HubLogin.Oidc)?.let { Url(it.settings.issuer).host },
    )

/**
 * Whether [url] opens in the dashboard tab: an https page of one of [hosts], or a plain http page of the hub when the
 * owner chose a plain http hub. Other sites and other schemes (mail, tel, intents) open outside the app.
 */
fun staysInDashboard(
    url: String,
    hub: String,
    hosts: Set<String>,
): Boolean {
    val target = runCatching { Url(url) }.getOrNull() ?: return false
    return target.host in hosts && schemeAllowed(target, Url(hub))
}

/** https, or plain http on the host of a plain http hub. */
private fun schemeAllowed(
    target: Url,
    hub: Url,
): Boolean =
    when (target.protocol) {
        URLProtocol.HTTPS -> true
        URLProtocol.HTTP -> hub.protocol == URLProtocol.HTTP && hub.host == target.host
        else -> false
    }

/**
 * The hub's web UI inside the app. It keeps its page and its login while the app runs. Back goes back in the page
 * first. [openOutside] gets the links that do not stay. Passkey steps need the browser: a web view in an app has no
 * passkeys, so This phone links to the web UI in the browser.
 */
@Composable
expect fun HubDashboard(
    hub: String,
    hosts: Set<String>,
    visible: Boolean,
    openOutside: (String) -> Unit,
    modifier: Modifier = Modifier,
)
