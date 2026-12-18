package io.github.kbirger.clauderc.shell

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

@Composable
actual fun HubShell(
    page: ShellPage,
    path: String,
    modifier: Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var canGoBack by remember { mutableStateOf(false) }
    // Counts the web views that Android took away (renderer crash or memory): each one gives a new web view.
    var renderers by remember { mutableIntStateOf(0) }
    val webView =
        remember(page.hub, renderers) {
            context.shellWebView(page, scope, ViewEvents(onHistory = { canGoBack = it }, onGone = { renderers++ }))
        }
    LaunchedEffect(webView, path) {
        page.beforeLoad()
        webView.loadUrl(page.hub + path)
    }
    BackHandler(enabled = canGoBack) { webView.goBack() }
    key(webView) {
        AndroidView(
            factory = { webView.also { (it.parent as? ViewGroup)?.removeView(it) } },
            modifier = modifier.fillMaxSize(),
        )
    }
}

// The hub's web UI needs JavaScript and local storage. Pages of other sites never load here (staysInShell).
@SuppressLint("SetJavaScriptEnabled")
private fun Context.shellWebView(
    page: ShellPage,
    scope: CoroutineScope,
    events: ViewEvents,
): WebView =
    WebView(this).apply {
        // Without match_parent the web view measures as tall as its content, and a page sized to the viewport grows
        // without end.
        layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        CookieManager.getInstance().setAcceptCookie(true)
        addBridge(this, page, scope)
        webViewClient = ShellClient(page, events)
    }

/**
 * Gives the page the bridge object, for the hub's origin only. The bridge checks the origin and the main frame again.
 * A web view without the feature (a very old WebView) gets no bridge, and the web UI then works as in a browser.
 */
private fun addBridge(
    webView: WebView,
    page: ShellPage,
    scope: CoroutineScope,
) {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
        return
    }
    val origins = setOf(originOf(page.hub))
    WebViewCompat.addWebMessageListener(webView, BRIDGE_NAME, origins) { _, message, origin, mainFrame, reply ->
        val text = message.data
        if (text != null) {
            scope.launch {
                page.bridge.answer(text, originText(origin), mainFrame)?.let(reply::postMessage)
            }
        }
    }
}

/** The origin as the bridge compares it: no trailing slash. */
private fun originText(origin: Uri): String = origin.toString().removeSuffix("/")

/** What the web view tells the shell: whether it can go back, and that Android took its renderer away. */
private class ViewEvents(
    val onHistory: (Boolean) -> Unit,
    val onGone: () -> Unit,
)

private class ShellClient(
    private val page: ShellPage,
    private val events: ViewEvents,
) : WebViewClient() {
    /** The renderer crashed or was killed: this web view is dead, so it goes, and the shell makes a new one. */
    override fun onRenderProcessGone(
        view: WebView,
        detail: RenderProcessGoneDetail,
    ): Boolean {
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
        events.onGone()
        return true
    }

    override fun shouldOverrideUrlLoading(
        view: WebView,
        request: WebResourceRequest,
    ): Boolean {
        val url = request.url.toString()
        if (staysInShell(url, page.hub)) {
            return false
        }
        page.openOutside(url)
        return true
    }

    override fun doUpdateVisitedHistory(
        view: WebView,
        url: String?,
        isReload: Boolean,
    ) {
        events.onHistory(view.canGoBack())
    }
}
