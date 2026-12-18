package io.github.kbirger.clauderc.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable

/** The colors of the app when the platform gives none of its own: Material's light or dark set. */
fun fallbackColorScheme(dark: Boolean): ColorScheme = if (dark) darkColorScheme() else lightColorScheme()

/** The platform's colors for [dark] or light, such as Android's colors from the wallpaper. */
@Composable
expect fun platformColorScheme(dark: Boolean): ColorScheme

/** The app's theme: light or dark after the system setting, and it follows a change at once. */
@Composable
fun AppTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = platformColorScheme(isSystemInDarkTheme()), content = content)
}
