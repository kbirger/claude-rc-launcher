package io.github.kbirger.clauderc.app

import android.webkit.CookieManager
import io.github.kbirger.clauderc.auth.HubSession
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume

private const val MS_PER_SECOND = 1000L

/**
 * Puts the app's hub session into the web view's cookie for [hub] (spec 2026-12-16, decision 3), as the hub would set
 * it in a browser: HttpOnly, SameSite=Lax, Secure on an https hub. Null removes the web view's cookies.
 */
suspend fun putWebCookie(
    hub: String,
    session: HubSession?,
) {
    val cookies = CookieManager.getInstance()
    if (session == null) {
        suspendCancellableCoroutine { done -> cookies.removeAllCookies { done.resume(Unit) } }
        cookies.flush()
        return
    }
    val maxAge = ((session.expiresAtMs - System.currentTimeMillis()) / MS_PER_SECOND).coerceAtLeast(0)
    val secure = if (session.secure) "; Secure" else ""
    val line = "${session.name}=${session.value}; Path=/; Max-Age=$maxAge; HttpOnly; SameSite=Lax$secure"
    suspendCancellableCoroutine { done -> cookies.setCookie(hub, line) { done.resume(Unit) } }
    cookies.flush()
}
