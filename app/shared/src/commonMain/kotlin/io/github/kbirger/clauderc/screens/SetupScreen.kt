package io.github.kbirger.clauderc.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import io.github.kbirger.clauderc.guardUnexpected
import io.github.kbirger.clauderc.platform.KeyPrompt
import kotlinx.coroutines.launch

/** "This phone's keys are gone": Android wipes keys that need the screen lock when the lock is removed. */
const val KEYS_GONE = "This phone's keys are gone"

private val JOIN_PROMPT = KeyPrompt("Set up this phone", "Make this phone's keys")

/** Set up this phone, SSH step: name the phone, join the vault, and show the code to compare on the web. */
@Composable
fun SetupScreen(
    model: SshSetupModel,
    defaultName: String,
    slotGone: Boolean,
    onJoined: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by model.state.collectAsState()
    val scope = rememberCoroutineScope()
    LaunchedEffect(model) { guardUnexpected(model::showFailure) { model.check() } }
    LaunchedEffect(state) { if (state == SetupState.Joined) onJoined() }
    Column(modifier = modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text("Set up this phone", style = MaterialTheme.typography.headlineSmall)
        if (slotGone) {
            Text("This phone's SSH unlock is no longer in the vault, for example after a rotation. Join again.")
        }
        when (val shown = state) {
            SetupState.Ready, SetupState.Expired ->
                JoinForm(
                    defaultName,
                    expired = shown == SetupState.Expired,
                ) { name -> scope.launch { guardUnexpected(model::showFailure) { model.join(name, JOIN_PROMPT) } } }
            is SetupState.Waiting -> WaitingForConfirm(shown.code)
            else -> Text(setupText(shown))
        }
    }
}

private val SETUP_TEXTS =
    mapOf(
        SetupState.NeedsWebSetup to
            "Set up SSH access on the hub's web UI first. The phone then joins as one more unlock.",
        SetupState.MoveKeysFirst to "$MOVE_KEYS_FIRST, on the hub's web UI.",
        SetupState.KeysGone to "$KEYS_GONE. Set the phone up again.",
        SetupState.Joined to "This phone is an SSH unlock now.",
    )

private fun setupText(state: SetupState): String =
    (state as? SetupState.Failed)?.message ?: SETUP_TEXTS[state] ?: "Checking the hub"

@Composable
private fun JoinForm(
    defaultName: String,
    expired: Boolean,
    onJoin: (String) -> Unit,
) {
    var name by remember { mutableStateOf(defaultName) }
    if (expired) {
        Text("The 10 minutes passed before the confirm. Ask again.")
    }
    Text(
        "SSH unlock: this phone joins the hub's vault, and you confirm it on the web with a passkey or the passphrase.",
    )
    OutlinedTextField(
        value = name,
        onValueChange = { name = it.take(MAX_NAME) },
        label = { Text("Name of this phone") },
        singleLine = true,
        modifier = Modifier.fillMaxWidth(),
    )
    Button(onClick = { onJoin(name.trim()) }, enabled = name.isNotBlank(), modifier = Modifier.fillMaxWidth()) {
        Text("Join the vault")
    }
}

@Composable
private fun WaitingForConfirm(code: String) {
    Text("SSH unlock: waiting for you to confirm on the web.")
    Text("Open Settings, SSH, Unlock methods on the hub's web UI, check that it shows this code, and confirm.")
    Text(
        code.chunked(CODE_GROUP).joinToString(" "),
        style = MaterialTheme.typography.displaySmall,
        fontFamily = FontFamily.Monospace,
    )
    CircularProgressIndicator()
}

private const val MAX_NAME = 40
private const val CODE_GROUP = 3
