package io.github.kbirger.clauderc.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import io.github.kbirger.clauderc.guardUnexpected
import io.github.kbirger.clauderc.platform.KeyPrompt
import io.github.kbirger.clauderc.ssh.SshGrant
import kotlinx.coroutines.launch

private val APPROVE_PROMPT = KeyPrompt("Approve SSH access", "Open the hub's vault for this request")

private const val QUARTER_HOUR = 15
private const val HOUR = 60
private const val FOUR_HOURS = 240
private val COMMON_MINUTES = listOf(QUARTER_HOUR, HOUR, FOUR_HOURS)

/** The hub's cap of a grant's minutes. */
const val MAX_MINUTES = 480

/** The minutes that the sheet offers: what the request asked for, and a few common lengths. */
fun minuteChoices(requested: Int): List<Int> =
    (COMMON_MINUTES + requested).filter { it in 1..MAX_MINUTES }.distinct().sorted()

/** The SSH approve sheet: the request, the minutes, and the note that the hub picks the key. */
@Composable
fun ApproveSheet(
    grant: SshGrant,
    model: RequestsModel,
    onClose: (ApproveResult?) -> Unit,
    modifier: Modifier = Modifier,
) {
    var minutes by remember(grant.id) { mutableStateOf(grant.minutes.takeIf { it > 0 } ?: DEFAULT_MINUTES) }
    var problem by remember(grant.id) { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    Column(modifier = modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text(grantTitle(grant), style = MaterialTheme.typography.headlineSmall)
        if (!grant.maintenance) {
            MinutesChoice(grant.minutes, minutes) { minutes = it }
        }
        Text(HUB_PICKS_THE_KEY)
        problem?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        Button(
            onClick = {
                scope.launch {
                    guardUnexpected({ problem = it }) {
                        when (val result = model.approve(grant, minutes, APPROVE_PROMPT)) {
                            is ApproveResult.Failed -> problem = result.message
                            else -> onClose(result)
                        }
                    }
                }
            },
            modifier = Modifier.fillMaxWidth(),
        ) { Text("Approve") }
        OutlinedButton(onClick = { onClose(null) }, modifier = Modifier.fillMaxWidth()) { Text("Back") }
    }
}

@Composable
private fun MinutesChoice(
    requested: Int,
    chosen: Int,
    onChoose: (Int) -> Unit,
) {
    Text("For how long")
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (choice in minuteChoices(requested)) {
            FilterChip(selected = choice == chosen, onClick = { onChoose(choice) }, label = { Text("$choice min") })
        }
    }
}

private const val DEFAULT_MINUTES = 60
