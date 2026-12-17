package io.github.kbirger.clauderc.screens

import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable

/** The login ended and the app could not renew it, for example after the identity provider ended the session. */
@Composable
fun LogInAgain(onLogIn: () -> Unit) {
    Text("Your login to the hub ended. Log in again to see and approve requests.")
    Button(onClick = onLogIn) { Text("Log in") }
}
