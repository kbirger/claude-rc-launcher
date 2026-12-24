package io.github.kbirger.clauderc.shell

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.github.kbirger.clauderc.AppDeps
import io.github.kbirger.clauderc.Place
import io.github.kbirger.clauderc.auth.HubSession
import io.github.kbirger.clauderc.placeOf
import io.github.kbirger.clauderc.push.PushRequest
import io.github.kbirger.clauderc.screens.SetupScreen
import io.github.kbirger.clauderc.screens.SshSetupModel
import io.github.kbirger.clauderc.settings.HubSettings
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CompletableDeferred

/** How long the session must still last when the shell loads a page. */
private const val LOAD_MIN_LEFT_MS = 5 * 60_000L

/** The page of a tapped notification's request, or the start page. Access requests opens the phone's approval. */
fun shellPath(openRequest: PushRequest?): String =
    when (openRequest) {
        null -> "/"
        is PushRequest.SshGrant -> "/access?grant=${openRequest.id.encodeURLParameter()}"
        is PushRequest.SudoRequest -> "/access?sudo-request=${openRequest.id.encodeURLParameter()}"
        is PushRequest.DeviceChange -> "/access?change=${openRequest.id.encodeURLParameter()}"
    }

/**
 * The shell: the hub's web UI full screen, with the bridge to the phone's keys, push and browser tabs. The vault join
 * shows natively over it, because it makes the keys and shows the code to compare on the web. [onLeave] gets the place
 * to go to when the login ended or the hub cannot renew it now.
 */
@Composable
fun ShellScreen(
    deps: AppDeps,
    settings: HubSettings,
    openRequest: PushRequest?,
    onLeave: (Place) -> Unit,
    modifier: Modifier = Modifier,
) {
    var joining by remember { mutableStateOf<CompletableDeferred<String>?>(null) }
    val page =
        remember(settings) {
            val platform = Platform(deps, settings) { ask -> joining = ask }
            platform.onLeave = onLeave
            shellPage(deps, settings, platform)
        }
    Box(modifier = modifier.fillMaxSize()) {
        HubShell(page, shellPath(openRequest))
        joining?.let { ask -> JoinOverlay(deps, settings, ask) { joining = null } }
    }
}

private const val MS_PER_SECOND = 1000L

private fun shellPage(
    deps: AppDeps,
    settings: HubSettings,
    platform: Platform,
): ShellPage {
    val session = deps.sessionFor(settings)
    val parts = ShellParts(deps.clientFor(settings), session, deps.keys, deps.phone, deps.browser)
    return ShellPage(
        hub = settings.hub,
        bridge = ShellBridge(settings.hub, AppShellActions(settings.hub, parts, platform)),
        beforeLoad = {
            val next =
                placeOf(settings) {
                    deps.putCookie(settings.hub, session.freshSession(LOAD_MIN_LEFT_MS))
                    Place.Shell(settings)
                }
            if (next !is Place.Shell) {
                platform.onLeave(next)
            }
        },
        openOutside = deps::openInBrowser,
    )
}

/** The native join of the vault, over the web view. It answers the bridge's `join` when it ends. */
@Composable
private fun JoinOverlay(
    deps: AppDeps,
    settings: HubSettings,
    ask: CompletableDeferred<String>,
    onEnd: () -> Unit,
) {
    val model = remember(ask) { SshSetupModel(deps.clientFor(settings), deps.keys, deps.phone) }
    val end = { result: String ->
        ask.complete(result)
        onEnd()
    }
    Surface(modifier = Modifier.fillMaxSize()) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            SetupScreen(model, deps.deviceName(), slotGone = false, onJoined = { end("done") })
            TextButton(onClick = { end("cancelled") }) { Text("Cancel") }
        }
    }
}

/** The platform side of the shell: the app's deps, and the join that the screen shows. */
private class Platform(
    private val deps: AppDeps,
    private val settings: HubSettings,
    private val showJoin: (CompletableDeferred<String>) -> Unit,
) : ShellPlatform {
    var onLeave: (Place) -> Unit = {}

    override suspend fun putCookie(
        hub: String,
        session: HubSession?,
    ) = deps.putCookie(hub, session)

    override suspend fun pushOn(): Boolean = deps.pushOn()

    override suspend fun setPush(on: Boolean): Boolean = deps.setPush(deps.clientFor(settings), on)

    override fun androidVersion(): Int = deps.platformVersion

    override fun deviceName(): String = deps.deviceName()

    override fun nowSeconds(): Long = deps.nowMs() / MS_PER_SECOND

    override suspend fun join(): String {
        val ask = CompletableDeferred<String>()
        showJoin(ask)
        return ask.await()
    }

    override fun loginNeeded() = onLeave(Place.LoginNeeded(settings))
}
