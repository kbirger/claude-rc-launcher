package io.github.kbirger.clauderc

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.github.kbirger.clauderc.connect.ConnectScreen
import io.github.kbirger.clauderc.screens.ConnectModel
import io.github.kbirger.clauderc.screens.ConnectState
import io.github.kbirger.clauderc.screens.KEYS_GONE
import io.github.kbirger.clauderc.screens.LogInAgain
import io.github.kbirger.clauderc.screens.SetupScreen
import io.github.kbirger.clauderc.screens.SshSetupModel
import io.github.kbirger.clauderc.settings.HubSettings
import io.github.kbirger.clauderc.theme.AppTheme
import io.github.kbirger.clauderc.theme.ClaudeRcMark
import kotlinx.coroutines.launch

/** The app's screens. Content stays clear of the system bars. [openGrantId] is the grant of a tapped notification. */
@Composable
fun App(
    deps: AppDeps,
    openGrantId: String? = null,
) {
    var place by remember { mutableStateOf<Place>(Place.Loading) }
    val scope = rememberCoroutineScope()
    val go: (suspend () -> Place) -> Unit = { next ->
        scope.launch { guardUnexpected({ place = Place.Failed(it) }) { place = next() } }
    }
    LaunchedEffect(deps) { go { startPlace(deps) } }
    AppTheme {
        Surface(modifier = Modifier.fillMaxSize()) {
            PlaceContent(place, deps, openGrantId, go)
        }
    }
}

/** The screen of [place]. [go] moves the app to the place that a step gives. */
@Composable
private fun PlaceContent(
    place: Place,
    deps: AppDeps,
    openGrantId: String?,
    go: (suspend () -> Place) -> Unit,
) {
    val modifier = Modifier.safeDrawingPadding()
    when (place) {
        Place.Connect -> Connect(deps, modifier) { settings -> go { startPlace(deps, settings) } }
        is Place.Setup -> Setup(deps, place, modifier) { go { Place.Main(place.settings) } }
        is Place.KeysGone -> KeysGone(modifier) { go { forgetKeys(deps, place.settings) } }
        is Place.Main -> MainScreen(deps, place.settings, openGrantId, modifier)
        else -> LoadingOrFailed(place, deps, modifier, go)
    }
}

@Composable
private fun Connect(
    deps: AppDeps,
    modifier: Modifier,
    onConnected: (HubSettings) -> Unit,
) {
    val model = remember(deps) { ConnectModel(deps.connectSteps) }
    val state by model.state.collectAsState()
    LaunchedEffect(state) { (state as? ConnectState.Connected)?.let { onConnected(it.settings) } }
    ConnectScreen(model, modifier)
}

@Composable
private fun Setup(
    deps: AppDeps,
    place: Place.Setup,
    modifier: Modifier,
    onJoined: () -> Unit,
) {
    val model = remember(place) { SshSetupModel(deps.clientFor(place.settings), deps.keys, deps.phone) }
    SetupScreen(model, deps.deviceName(), place.slotGone, onJoined, modifier)
}

/** The start screen while the app checks the phone, like the web app's splash: the mark, centered. */
@Composable
private fun LoadingMark() {
    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { ClaudeRcMark(MARK_SIZE) }
}

private val MARK_SIZE = 128.dp

/** "Loading", or a failure with a way to start again. */
@Composable
private fun LoadingOrFailed(
    place: Place,
    deps: AppDeps,
    modifier: Modifier,
    go: (suspend () -> Place) -> Unit,
) {
    Column(modifier = modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        when (place) {
            is Place.LoginNeeded ->
                LogInAgain {
                    go {
                        deps.connectSteps.logIn(place.settings)
                        startPlace(deps, place.settings)
                    }
                }
            is Place.Failed -> {
                Text(place.message)
                Button(onClick = { go { startPlace(deps) } }) { Text("Try again") }
            }
            else -> LoadingMark()
        }
    }
}

@Composable
private fun KeysGone(
    modifier: Modifier,
    onSetUpAgain: () -> Unit,
) {
    Column(modifier = modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text(KEYS_GONE, style = MaterialTheme.typography.headlineSmall)
        Text(
            "Android removes the keys of an app when the screen lock is turned off. Set the phone up again, and " +
                "remove the old unlock on the hub's web UI.",
        )
        Button(onClick = onSetUpAgain) { Text("Set up again") }
    }
}
