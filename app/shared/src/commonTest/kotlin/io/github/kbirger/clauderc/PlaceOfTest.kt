package io.github.kbirger.clauderc

import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.auth.LoginNeeded
import io.github.kbirger.clauderc.auth.RenewFailed
import io.github.kbirger.clauderc.settings.HubSettings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import kotlinx.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class PlaceOfTest {
    private val settings = HubSettings("https://rc.example.com", HubLogin.Hub)

    @Test
    fun anEndedLoginAsksForALogin() =
        runTest { assertEquals(Place.LoginNeeded(settings), placeOf(settings) { throw LoginNeeded() }) }

    @Test
    fun aRenewalThatFailedForNowOffersToTryAgain() =
        runTest {
            val place = placeOf(settings) { throw RenewFailed("identity provider unavailable") }
            assertEquals(Place.Failed("identity provider unavailable"), place)
        }

    @Test
    fun aHubThatDoesNotAnswerOffersToTryAgain() =
        runTest {
            val place = placeOf(settings) { throw IOException("timeout") }
            assertEquals(Place.Failed("Cannot reach https://rc.example.com: timeout"), place)
        }

    @Test
    fun aCancelledStepIsNoFailure() =
        runTest {
            assertFailsWith<CancellationException> { placeOf(settings) { throw CancellationException("closed") } }
        }
}
