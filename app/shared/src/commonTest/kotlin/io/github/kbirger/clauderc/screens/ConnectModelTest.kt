package io.github.kbirger.clauderc.screens

import io.github.kbirger.clauderc.api.Approver
import io.github.kbirger.clauderc.api.HubConfig
import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.api.HubTooOld
import io.github.kbirger.clauderc.guardUnexpected
import io.github.kbirger.clauderc.settings.HubSettings
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals

private val TRUSTED = HubConfig(HubLogin.TrustedNetwork, Approver(1, sshDevice = true, sudoDevices = false))

private class Recorder {
    val fetched = mutableListOf<String>()
    val saved = mutableListOf<HubSettings>()

    fun steps(
        config: (String) -> HubConfig = { TRUSTED },
        logIn: suspend (HubSettings) -> Unit = {},
    ): ConnectSteps =
        ConnectSteps(
            fetchConfig = { hub ->
                fetched += hub
                config(hub)
            },
            logIn = logIn,
            save = { saved += it },
        )
}

class ConnectModelTest {
    @Test
    fun anHttpsHubConnectsAndIsSaved() =
        runTest {
            val recorder = Recorder()
            val model = ConnectModel(recorder.steps())
            model.submit("rc.example.com")
            val settings = HubSettings("https://rc.example.com", HubLogin.TrustedNetwork)
            assertEquals(ConnectState.Connected(settings), model.state.value)
            assertEquals(listOf(settings), recorder.saved)
        }

    @Test
    fun aPlainHttpHubWaitsForTheWarning() =
        runTest {
            val recorder = Recorder()
            val model = ConnectModel(recorder.steps())
            model.submit("http://192.168.1.5:8080")
            assertEquals(ConnectState.ConfirmPlainHttp("http://192.168.1.5:8080"), model.state.value)
            assertEquals(emptyList(), recorder.fetched, "nothing goes to the address before the owner accepts")
            model.acceptPlainHttp()
            assertEquals(listOf("http://192.168.1.5:8080"), recorder.fetched)
        }

    @Test
    fun anOldHubOrABadAddressShowsTheProblem() =
        runTest {
            val model = ConnectModel(Recorder().steps { throw HubTooOld() })
            model.submit("rc.example.com")
            assertEquals(ConnectState.Typing(HubTooOld().message), model.state.value)
            model.submit("https://rc.example.com/path")
            assertEquals(ConnectState.Typing("This is not a hub address."), model.state.value)
        }

    @Test
    fun aFailureThatNoStepExpectsShowsAsAProblemAndDoesNotCrash() =
        runTest {
            val model =
                ConnectModel(Recorder().steps(logIn = { throw UnsupportedOperationException("id token check") }))
            guardUnexpected(model::showFailure) { model.submit("rc.example.com") }
            assertEquals(
                ConnectState.Typing("Something went wrong (UnsupportedOperationException): id token check"),
                model.state.value,
            )
        }
}
