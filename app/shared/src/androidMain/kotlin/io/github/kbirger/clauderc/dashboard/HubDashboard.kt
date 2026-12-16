package io.github.kbirger.clauderc.dashboard

import android.annotation.SuppressLint
import android.content.Context
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature

/** A web view of the hub. The screen keeps it composed while the tab is hidden, so its page survives a tab change. */
@Composable
actual fun HubDashboard(
    hub: String,
    hosts: Set<String>,
    visible: Boolean,
    openOutside: (String) -> Unit,
    modifier: Modifier,
) {
    val context = LocalContext.current
    var canGoBack by remember { mutableStateOf(false) }
    val webView = remember(hub) { hubWebView(context, Site(hub, hosts, openOutside)) { canGoBack = it } }
    BackHandler(enabled = visible && canGoBack) { webView.goBack() }
    // A view is not clipped to a zero height, so a hidden dashboard is also GONE, or it draws over the other tabs.
    AndroidView(
        factory = { webView.also { (it.parent as? ViewGroup)?.removeView(it) } },
        update = { it.visibility = if (visible) View.VISIBLE else View.GONE },
        modifier = modifier.fillMaxWidth(),
    )
}

private class Site(
    val hub: String,
    val hosts: Set<String>,
    val openOutside: (String) -> Unit,
)

// The hub's web UI needs JavaScript and local storage. Pages of other sites never load here (staysInDashboard).
@SuppressLint("SetJavaScriptEnabled")
private fun hubWebView(
    context: Context,
    site: Site,
    onHistory: (Boolean) -> Unit,
): WebView =
    WebView(context).apply {
        // Without match_parent the web view measures as tall as its content, and a page sized to the viewport (100vh),
        // such as authentik's login, grows without end and draws its form screens below.
        layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        allowPasskeys(this)
        CookieManager.getInstance().setAcceptCookie(true)
        webViewClient =
            object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest,
                ): Boolean {
                    val url = request.url.toString()
                    if (staysInDashboard(url, site.hub, site.hosts)) {
                        return false
                    }
                    site.openOutside(url)
                    return true
                }

                override fun doUpdateVisitedHistory(
                    view: WebView,
                    url: String?,
                    isReload: Boolean,
                ) {
                    onHistory(view.canGoBack())
                }
            }
        loadUrl(site.hub)
    }

// Passkeys (WebAuthn) of the hub and of the login site. Android allows them only for a site whose
// /.well-known/assetlinks.json names this app and its signing key. A WebView without the feature keeps passkeys off.
private fun allowPasskeys(webView: WebView) {
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
        WebSettingsCompat.setWebAuthenticationSupport(
            webView.settings,
            WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP,
        )
    }
}
