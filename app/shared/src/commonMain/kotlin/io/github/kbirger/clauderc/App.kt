package io.github.kbirger.clauderc

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import io.github.kbirger.clauderc.connect.ConnectScreen

/** The app's screens. The skeleton has only the Connect screen. Content stays clear of the system bars. */
@Composable
fun App(onConnect: (origin: String) -> Unit = {}) {
    MaterialTheme {
        Surface(modifier = Modifier.fillMaxSize()) {
            ConnectScreen(onConnect = onConnect, modifier = Modifier.safeDrawingPadding())
        }
    }
}
