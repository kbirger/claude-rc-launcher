package io.github.kbirger.clauderc.theme

import androidx.compose.ui.graphics.luminance
import kotlin.test.Test
import kotlin.test.assertTrue

class AppThemeTest {
    @Test
    fun theDarkSchemeIsDarkAndTheLightSchemeIsLight() {
        assertTrue(fallbackColorScheme(dark = true).background.luminance() < HALF)
        assertTrue(fallbackColorScheme(dark = false).background.luminance() > HALF)
    }

    private companion object {
        const val HALF = 0.5f
    }
}
