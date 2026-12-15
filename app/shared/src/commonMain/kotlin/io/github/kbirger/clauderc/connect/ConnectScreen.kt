package io.github.kbirger.clauderc.connect

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

/** The first screen: the hub address, typed or scanned from the web's Phone app page. The login comes next. */
@Composable
fun ConnectScreen(
    onConnect: (origin: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    var address by remember { mutableStateOf("") }
    var problem by remember { mutableStateOf<String?>(null) }

    Column(modifier = modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text("Connect to your hub", style = MaterialTheme.typography.headlineSmall)
        Text("Type the hub address, or scan the code on the Phone app page of the hub's web UI.")
        OutlinedTextField(
            value = address,
            onValueChange = { typed ->
                address = typed
                problem = null
            },
            label = { Text("Hub address") },
            singleLine = true,
            isError = problem != null,
            supportingText = problem?.let { reason -> { Text(reason) } },
            modifier = Modifier.fillMaxWidth(),
        )
        Button(
            onClick = {
                when (val parsed = parseHubAddress(address)) {
                    is HubAddress.Valid -> onConnect(parsed.origin)
                    is HubAddress.Invalid -> problem = parsed.reason
                    // The Connect screen of task 12 asks the owner to confirm the warning before it goes on.
                    is HubAddress.PlainHttp -> problem = PLAIN_HTTP_WARNING
                }
            },
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text("Connect")
        }
    }
}
