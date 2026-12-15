package io.github.kbirger.clauderc

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import io.github.kbirger.clauderc.screens.ApproveSheet
import io.github.kbirger.clauderc.screens.RequestsModel
import io.github.kbirger.clauderc.screens.RequestsScreen
import io.github.kbirger.clauderc.screens.RequestsState
import io.github.kbirger.clauderc.screens.ThisPhoneScreen
import io.github.kbirger.clauderc.settings.HubSettings
import io.github.kbirger.clauderc.ssh.SshGrant

/** The two tabs of a phone that is set up: Requests and This phone, and the approve sheet over them. */
@Composable
fun MainScreen(
    deps: AppDeps,
    settings: HubSettings,
    openGrantId: String?,
    modifier: Modifier = Modifier,
) {
    val model = remember(settings) { RequestsModel(deps.clientFor(settings), deps.keys, deps.phone) }
    val requests by model.state.collectAsState()
    var tab by remember { mutableStateOf(Tab.Requests) }
    var open by remember { mutableStateOf<SshGrant?>(null) }
    var wanted by remember(openGrantId) { mutableStateOf(openGrantId) }
    LaunchedEffect(requests, wanted) {
        val grant =
            (requests as? RequestsState.Loaded)?.grants?.firstOrNull { it.id == wanted } ?: return@LaunchedEffect
        open = grant
        wanted = null
    }
    Column(modifier = modifier.fillMaxSize()) {
        val sheet = open
        val content = Modifier.weight(1f)
        when {
            sheet != null -> ApproveSheet(sheet, model, onClose = { open = null }, modifier = content)
            tab == Tab.Requests -> RequestsScreen(model, onOpen = { open = it }, modifier = content)
            else -> ThisPhoneScreen(deps, settings.hub, modifier = content)
        }
        NavigationBar {
            for (item in Tab.entries) {
                NavigationBarItem(
                    selected = tab == item,
                    onClick = { tab = item },
                    icon = {},
                    label = { Text(item.label) },
                )
            }
        }
    }
}

private enum class Tab(
    val label: String,
) {
    Requests("Requests"),
    ThisPhone("This phone"),
}
