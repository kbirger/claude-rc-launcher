package io.github.kbirger.clauderc

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.github.kbirger.clauderc.theme.AppTheme

/** The trace of the app's last crash, shown at the next start so the owner can copy it and report it. */
@Composable
fun CrashReport(
    trace: String,
    onCopy: () -> Unit,
    onClose: () -> Unit,
) {
    AppTheme {
        Surface(modifier = Modifier.fillMaxSize()) {
            Column(
                modifier = Modifier.safeDrawingPadding().padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("The app closed with an error last time", style = MaterialTheme.typography.headlineSmall)
                Text("Copy the text below and send it to the developer.")
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Button(onClick = onCopy) { Text("Copy") }
                    OutlinedButton(onClick = onClose) { Text("Continue") }
                }
                SelectionContainer(modifier = Modifier.weight(1f).verticalScroll(rememberScrollState())) {
                    Text(trace, style = MaterialTheme.typography.bodySmall)
                }
            }
        }
    }
}
