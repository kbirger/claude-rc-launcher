package io.github.kbirger.clauderc.platform

/** The scheme of the app's own links. The hub sends a browser tab back to the app with it. */
const val APP_SCHEME = "io.github.kbirger.clauderc"

/** A link back into the app, such as `io.github.kbirger.clauderc:/login?ticket=...`. */
data class AppLink(
    val path: String,
    val query: Map<String, String>,
)

/** The owner closed the browser tab before it came back to the app. */
class LoginCancelled : IllegalStateException("The login was closed")

/**
 * A hub page in the system browser (a Custom Tab), for the steps that need it: the login and the passkey steps. It
 * waits until the page sends the tab back to the app with an [AppLink].
 */
interface LoginBrowser {
    /** Opens [url] and gives back the app link that ends it. Throws [LoginCancelled] when the owner closes the tab. */
    suspend fun open(url: String): AppLink
}
