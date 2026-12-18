package io.github.kbirger.clauderc.auth

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.net.toUri
import io.github.kbirger.clauderc.platform.APP_SCHEME
import io.github.kbirger.clauderc.platform.AppLink
import io.github.kbirger.clauderc.platform.LoginBrowser
import io.github.kbirger.clauderc.platform.LoginCancelled
import kotlinx.coroutines.CompletableDeferred

/**
 * Hub pages in a Custom Tab. The page ends at an app link, which Android gives to the activity; the activity passes it
 * to [deliver]. When the activity comes back to the front with no link, the owner closed the tab: [returnedWithout].
 * [context] is the open activity, or null while no screen is open.
 */
class CustomTabLoginBrowser(
    private val context: () -> Context?,
) : LoginBrowser {
    @Volatile private var waiting: CompletableDeferred<AppLink?>? = null

    override suspend fun open(url: String): AppLink {
        val opener = context() ?: throw LoginNeeded()
        val result = CompletableDeferred<AppLink?>()
        waiting?.complete(null)
        waiting = result
        val intent = CustomTabsIntent.Builder().build()
        if (opener !is android.app.Activity) {
            // From a context that is not an activity, the tab needs a task of its own.
            intent.intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        intent.launchUrl(opener, url.toUri())
        return result.await() ?: throw LoginCancelled()
    }

    /** Gives an app link to the open tab's wait. True when it was one. */
    fun deliver(uri: Uri?): Boolean {
        val link = uri?.takeIf { it.scheme == APP_SCHEME } ?: return false
        val query = link.queryParameterNames.associateWith { link.getQueryParameter(it).orEmpty() }
        waiting?.complete(AppLink(link.path.orEmpty(), query))
        waiting = null
        return true
    }

    /** The activity is in front again without a link: the owner closed the tab. */
    fun returnedWithout() {
        waiting?.complete(null)
        waiting = null
    }
}
