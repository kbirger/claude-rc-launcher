package io.github.kbirger.clauderc.dashboard

import android.annotation.SuppressLint
import android.content.Context
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView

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
    Column(modifier = modifier) {
        if (visible) {
            TextButton(
                onClick = { openOutside(webView.url ?: hub) },
                modifier = Modifier.align(Alignment.End).padding(horizontal = 8.dp),
            ) { Text("Open in browser") }
        }
        AndroidView(
            factory = { webView.also { (it.parent as? ViewGroup)?.removeView(it) } },
            modifier = if (visible) Modifier.fillMaxWidth().weight(1f) else Modifier.fillMaxWidth().height(0.dp),
        )
    }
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
