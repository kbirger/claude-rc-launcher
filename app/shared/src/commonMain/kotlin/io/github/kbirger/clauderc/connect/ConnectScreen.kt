package io.github.kbirger.clauderc.connect

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.github.kbirger.clauderc.guardUnexpected
import io.github.kbirger.clauderc.screens.ConnectModel
import io.github.kbirger.clauderc.screens.ConnectState
import kotlinx.coroutines.launch

/** The first screen: the hub address from the web's Phone app page, then the login like the CLI's. */
@Composable
fun ConnectScreen(
    model: ConnectModel,
    modifier: Modifier = Modifier,
) {
    val state by model.state.collectAsState()
    val scope = rememberCoroutineScope()
    Column(modifier = modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text("Connect to your hub", style = MaterialTheme.typography.headlineSmall)
        when (val shown = state) {
            is ConnectState.ConfirmPlainHttp ->
                PlainHttpWarning(
                    origin = shown.origin,
                    onAccept = { scope.launch { guardUnexpected(model::showFailure) { model.acceptPlainHttp() } } },
                    onBack = model::back,
                )
            ConnectState.Working -> CircularProgressIndicator()
            is ConnectState.Typing ->
                AddressForm(
                    shown.problem,
                ) { typed -> scope.launch { guardUnexpected(model::showFailure) { model.submit(typed) } } }
            is ConnectState.Connected -> Text("Connected to ${shown.settings.hub}")
        }
    }
}

@Composable
private fun AddressForm(
    problem: String?,
    onSubmit: (String) -> Unit,
) {
    var address by remember { mutableStateOf("") }
    Text("Type the hub address that the Phone app page of the hub's web UI shows.")
    OutlinedTextField(
        value = address,
        onValueChange = { address = it },
        label = { Text("Hub address") },
        singleLine = true,
        isError = problem != null,
        supportingText = problem?.let { reason -> { Text(reason) } },
        modifier = Modifier.fillMaxWidth(),
    )
    Button(onClick = { onSubmit(address) }, modifier = Modifier.fillMaxWidth()) { Text("Connect") }
}

@Composable
private fun PlainHttpWarning(
    origin: String,
    onAccept: () -> Unit,
    onBack: () -> Unit,
) {
    Text(origin, style = MaterialTheme.typography.titleMedium)
    Text(PLAIN_HTTP_WARNING, color = MaterialTheme.colorScheme.error)
    Button(onClick = onAccept, modifier = Modifier.fillMaxWidth()) { Text("Use this address") }
    OutlinedButton(onClick = onBack, modifier = Modifier.fillMaxWidth()) { Text("Back") }
}
