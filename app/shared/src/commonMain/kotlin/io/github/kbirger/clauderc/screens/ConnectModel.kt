package io.github.kbirger.clauderc.screens

import io.github.kbirger.clauderc.api.HubConfig
import io.github.kbirger.clauderc.connect.HubAddress
import io.github.kbirger.clauderc.connect.parseHubAddress
import io.github.kbirger.clauderc.settings.HubSettings
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.io.IOException

/** What the Connect screen shows. */
sealed interface ConnectState {
    data class Typing(
        val problem: String? = null,
    ) : ConnectState

    /** A plain http address: the owner reads the warning and goes on, or goes back. */
    data class ConfirmPlainHttp(
        val origin: String,
    ) : ConnectState

    data object Working : ConnectState

    data class Connected(
        val settings: HubSettings,
    ) : ConnectState
}

/** The steps that connect the app to a hub. The app gives the real ones; tests give their own. */
class ConnectSteps(
    val fetchConfig: suspend (hub: String) -> HubConfig,
    val logIn: suspend (HubSettings) -> Unit,
    val save: suspend (HubSettings) -> Unit,
)

/** Reads the typed hub address, checks the hub's `/cli/config`, logs in like the CLI, and keeps the settings. */
class ConnectModel(
    private val steps: ConnectSteps,
) {
    private val current = MutableStateFlow<ConnectState>(ConnectState.Typing())
    val state: StateFlow<ConnectState> = current.asStateFlow()

    /** Shows [problem] on the address form, for a failure that the steps do not expect. */
    fun showFailure(problem: String) {
        current.value = ConnectState.Typing(problem)
    }

    suspend fun submit(text: String) {
        when (val address = parseHubAddress(text)) {
            is HubAddress.Invalid -> current.value = ConnectState.Typing(address.reason)
            is HubAddress.PlainHttp -> current.value = ConnectState.ConfirmPlainHttp(address.origin)
            is HubAddress.Valid -> connect(address.origin)
        }
    }

    /** After the warning of a plain http address. */
    suspend fun acceptPlainHttp() {
        (current.value as? ConnectState.ConfirmPlainHttp)?.let { connect(it.origin) }
    }

    fun back() {
        current.value = ConnectState.Typing()
    }

    private suspend fun connect(origin: String) {
        current.value = ConnectState.Working
        current.value =
            try {
                val settings = HubSettings(origin, steps.fetchConfig(origin).login)
                steps.logIn(settings)
                steps.save(settings)
                ConnectState.Connected(settings)
            } catch (failure: IllegalStateException) {
                ConnectState.Typing(failure.message)
            } catch (offline: IOException) {
                ConnectState.Typing("Cannot reach $origin: ${offline.message}")
            }
    }
}
