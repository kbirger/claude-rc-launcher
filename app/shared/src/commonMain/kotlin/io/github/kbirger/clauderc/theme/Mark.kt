// The numbers are the drawing, copied from the SVG; naming each coordinate would not make it clearer.
@file:Suppress("MagicNumber")

package io.github.kbirger.clauderc.theme

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** The orange of the web app's mark. */
val MARK_ORANGE = Color(0xFFD97757)
private val EYES = Color(0xFF1F1A17)
private const val VIEW_BOX = 512f
private const val STROKE = 20f
private const val LEG_STROKE = 34f

/**
 * The web app's mark (web/static/favicon.svg) without its tile: the robot and two signal arcs, drawn in the SVG's
 * 512 unit box, with the robot group's transform (scale 1.7, translate -200.2 -220) applied to its numbers.
 */
@Composable
fun ClaudeRcMark(size: Dp = 96.dp) {
    Canvas(modifier = Modifier.size(size)) {
        scale(this.size.width / VIEW_BOX, pivot = Offset.Zero) {
            drawRobot()
            drawArcs()
        }
    }
}

private fun DrawScope.drawRobot() {
    roundRect(Offset(139.8f, 137f), Size(190.4f, 204f), 47.6f)
    roundRect(Offset(105.8f, 198.2f), Size(61.2f, 81.6f), 10.2f)
    roundRect(Offset(303f, 198.2f), Size(61.2f, 81.6f), 10.2f)
    for ((x, top, bottom) in listOf(
        Triple(184f, 332.5f, 366.5f),
        Triple(235f, 337.6f, 375f),
        Triple(286f, 332.5f, 366.5f),
    )) {
        drawLine(MARK_ORANGE, Offset(x, top), Offset(x, bottom), strokeWidth = LEG_STROKE, cap = StrokeCap.Round)
    }
    drawCircle(EYES, radius = 17f, center = Offset(194.2f, 225.4f))
    drawCircle(EYES, radius = 17f, center = Offset(275.8f, 225.4f))
}

private fun DrawScope.roundRect(
    topLeft: Offset,
    size: Size,
    radius: Float,
) {
    drawRoundRect(MARK_ORANGE, topLeft, size, CornerRadius(radius))
}

// The SVG's two arcs, "A100 170 0 0 1 389 341" from (389, 171) and "A215 215 0 0 1 428 363" from (428, 149), as
// parts of their ellipses: centers (302.4, 256) and (241.5, 256), from -30 to +30 degrees on each.
private fun DrawScope.drawArcs() {
    val style = Stroke(width = STROKE, cap = StrokeCap.Round)
    drawArc(MARK_ORANGE, -30f, 60f, false, Offset(202.4f, 86f), Size(200f, 340f), style = style)
    drawArc(MARK_ORANGE, -29.8f, 59.6f, false, Offset(26.5f, 41f), Size(430f, 430f), style = style)
}
