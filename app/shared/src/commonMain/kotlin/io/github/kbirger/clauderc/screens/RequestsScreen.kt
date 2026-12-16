package io.github.kbirger.clauderc.screens

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.github.kbirger.clauderc.ssh.SshGrant
import io.github.kbirger.clauderc.text.visible
import kotlinx.coroutines.delay

/** The SSH grants that wait for the owner. The list reloads every 5 seconds while it is open, as the web's does. */
@Composable
fun RequestsScreen(
    model: RequestsModel,
    onOpen: (SshGrant) -> Unit,
    onLogIn: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by model.state.collectAsState()
    LaunchedEffect(model) {
        while (true) {
            model.refresh()
            delay(POLL_MILLIS)
        }
    }
    Column(modifier = modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Requests", style = MaterialTheme.typography.headlineSmall)
        when (val shown = state) {
            RequestsState.Loading -> Text("Loading")
            is RequestsState.Failed -> Text(shown.message, color = MaterialTheme.colorScheme.error)
            is RequestsState.Loaded -> GrantList(shown.grants, onOpen)
            RequestsState.LoginNeeded -> LogInAgain(onLogIn)
        }
    }
}

@Composable
private fun GrantList(
    grants: List<SshGrant>,
    onOpen: (SshGrant) -> Unit,
) {
    if (grants.isEmpty()) {
        Text("Nothing waits for you.")
        return
    }
    LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        items(grants, key = { it.id }) { grant ->
            Card(modifier = Modifier.fillMaxWidth().clickable { onOpen(grant) }) {
                Column(modifier = Modifier.padding(16.dp)) {
                    Text(grantTitle(grant), style = MaterialTheme.typography.titleMedium)
                    grant.reason?.let { Text(visible(it)) }
                }
            }
        }
    }
}

/** The title of a grant: what asks for which target. Names come from the hub and show escaped. */
fun grantTitle(grant: SshGrant): String =
    if (grant.maintenance) {
        "Maintenance of ${visible(grant.targetId)} from ${visible(grant.nodeId)}"
    } else {
        "SSH to ${visible(grant.targetId)} from ${visible(grant.nodeId)}"
    }

/** The login ended and the app could not renew it, for example after the identity provider ended the session. */
@Composable
fun LogInAgain(onLogIn: () -> Unit) {
    Text("Your login to the hub ended. Log in again to see and approve requests.")
    Button(onClick = onLogIn) { Text("Log in") }
}
