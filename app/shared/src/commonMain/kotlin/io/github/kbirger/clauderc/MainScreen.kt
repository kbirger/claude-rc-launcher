package io.github.kbirger.clauderc

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.github.kbirger.clauderc.dashboard.HubDashboard
import io.github.kbirger.clauderc.dashboard.dashboardHosts
import io.github.kbirger.clauderc.screens.ApproveSheet
import io.github.kbirger.clauderc.screens.RequestsModel
import io.github.kbirger.clauderc.screens.RequestsScreen
import io.github.kbirger.clauderc.screens.RequestsState
import io.github.kbirger.clauderc.screens.ThisPhoneScreen
import io.github.kbirger.clauderc.settings.HubSettings
import io.github.kbirger.clauderc.ssh.SshGrant
import kotlinx.coroutines.launch

/**
 * The tabs of a phone that is set up: Requests, Dashboard (the hub's web UI) and This phone, and the approve sheet over
 * them. The dashboard stays composed once opened, so its page and login survive a tab change.
 */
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
        KeptDashboard(deps, settings, shown = sheet == null && tab == Tab.Dashboard)
        val content = Modifier.weight(1f)
        if (sheet != null) {
            ApproveSheet(sheet, model, onClose = { open = null }, modifier = content)
        } else {
            TabContent(tab, deps, settings, model, onOpen = { open = it }, onTab = { tab = it }, modifier = content)
        }
        TabBar(tab) { tab = it }
    }
}

/** Requests or This phone. The dashboard is not here: [KeptDashboard] draws it. */
@Composable
private fun TabContent(
    tab: Tab,
    deps: AppDeps,
    settings: HubSettings,
    model: RequestsModel,
    onOpen: (SshGrant) -> Unit,
    onTab: (Tab) -> Unit,
    modifier: Modifier,
) {
    val scope = rememberCoroutineScope()
    val logIn = {
        scope.launch {
            guardUnexpected(model::showFailure) {
                deps.connectSteps.logIn(settings)
                model.refresh()
            }
        }
        Unit
    }
    when (tab) {
        Tab.Requests -> RequestsScreen(model, onOpen = onOpen, onLogIn = logIn, modifier = modifier)
        Tab.ThisPhone -> ThisPhoneScreen(deps, settings.hub, { onTab(Tab.Dashboard) }, modifier = modifier)
        Tab.Dashboard -> Unit
    }
}

/** The dashboard, composed from its first opening on, so that its page and login survive a tab change. */
@Composable
private fun ColumnScope.KeptDashboard(
    deps: AppDeps,
    settings: HubSettings,
    shown: Boolean,
) {
    var opened by remember { mutableStateOf(false) }
    if (!opened && !shown) {
        return
    }
    opened = true
    val hosts = remember(settings) { dashboardHosts(settings) }
    HubDashboard(
        hub = settings.hub,
        hosts = hosts,
        visible = shown,
        openOutside = deps::openInBrowser,
        modifier = if (shown) Modifier.weight(1f) else Modifier.height(0.dp),
    )
}

@Composable
private fun TabBar(
    tab: Tab,
    onTab: (Tab) -> Unit,
) {
    NavigationBar {
        for (item in Tab.entries) {
            NavigationBarItem(
                selected = tab == item,
                onClick = { onTab(item) },
                icon = {},
                label = { Text(item.label) },
            )
        }
    }
}

private enum class Tab(
    val label: String,
) {
    Requests("Requests"),
    Dashboard("Dashboard"),
    ThisPhone("This phone"),
}
