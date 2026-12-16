package io.github.kbirger.clauderc.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import io.github.kbirger.clauderc.AppDeps

/**
 * This phone: its name, the short fingerprint of its signing key, its vault slot, the notification state with a Test
 * button, and links to the web. A slot is removed on the web, because that needs another slot's unlock.
 */
@Composable
fun ThisPhoneScreen(
    deps: AppDeps,
    hub: String,
    modifier: Modifier = Modifier,
) {
    var facts by remember { mutableStateOf(PhoneFacts(null, null, null)) }
    LaunchedEffect(deps) { facts = phoneFacts(deps) }
    Column(modifier = modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("This phone", style = MaterialTheme.typography.headlineSmall)
        Text("Name: ${facts.name ?: "not set up"}")
        Text("Key: ${facts.shortFingerprint ?: "none"}", fontFamily = FontFamily.Monospace)
        Text("SSH unlock: ${facts.slotId ?: "not joined"}")
        Text(if (deps.notificationsAllowed()) "Notifications: on" else "Notifications: off in Android settings")
        OutlinedButton(
            onClick = deps::showTestNotification,
            modifier = Modifier.fillMaxWidth(),
        ) { Text("Test notification") }
        OutlinedButton(onClick = { deps.openInBrowser("$hub/settings/ssh") }, modifier = Modifier.fillMaxWidth()) {
            Text("Remove this phone's unlock on the web")
        }
        OutlinedButton(onClick = { deps.openInBrowser(hub) }, modifier = Modifier.fillMaxWidth()) {
            Text("Open the web UI in your browser")
        }
    }
}
