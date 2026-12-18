package io.github.kbirger.clauderc.screens

import io.github.kbirger.clauderc.phone.PhoneRecord
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

private val OK = HttpStatusCode.OK
private const val SET_UP = """{"setUp":true,"vaultVersion":2}"""
private const val PASS_SLOT = """{"id":"s-pass","type":"passphrase"}"""
private const val PHONE_SLOT = """{"id":"s-phone","type":"device"}"""
private const val WAITING_PHONE = """{"id":"s-phone","name":"Pixel","code":"123456"}"""
private const val WAITING = """{"slots":[$PASS_SLOT],"pendingPhones":[$WAITING_PHONE]}"""
private const val JOINED = """{"slots":[$PASS_SLOT,$PHONE_SLOT],"pendingPhones":[]}"""
private const val NOBODY_WAITS = """{"slots":[$PASS_SLOT],"pendingPhones":[]}"""

private fun hub(
    status: String = SET_UP,
    unlock: String = WAITING,
    dispatcher: CoroutineDispatcher? = null,
): FakeHub =
    FakeHub(
        mutableMapOf(
            "/ssh/status" to (OK to status),
            "/ssh/unlock" to (OK to unlock),
            "/ssh/unlock/slots/pending" to (OK to """{"id":"s-phone","code":"123456"}"""),
        ),
        dispatcher,
    )

class SshSetupModelTest {
    @Test
    fun aHubWithoutSshNeedsTheWebSetupFirst() =
        runTest {
            val model =
                SshSetupModel(
                    hub(status = """{"setUp":false,"vaultVersion":2}""").client,
                    FakeKeys(),
                    PhoneRecord(MapStore()),
                )
            model.check()
            assertEquals(SetupState.NeedsWebSetup, model.state.value)
        }

    @Test
    fun aVersionOneVaultNeedsTheMoveFirst() =
        runTest {
            val model =
                SshSetupModel(
                    hub(status = """{"setUp":true,"vaultVersion":1}""").client,
                    FakeKeys(),
                    PhoneRecord(MapStore()),
                )
            model.check()
            assertEquals(SetupState.MoveKeysFirst, model.state.value)
            val refusing = hub()
            refusing.answers["/ssh/unlock/slots/pending"] =
                HttpStatusCode.Conflict to """{"error":"$MOVE_KEYS_FIRST"}"""
            val pending = SshSetupModel(refusing.client, FakeKeys(), PhoneRecord(MapStore()))
            pending.join("Pixel", PROMPT)
            assertEquals(SetupState.MoveKeysFirst, pending.state.value)
        }

    @Test
    fun joiningMakesTheKeysShowsTheCodeAndWaitsForTheConfirm() =
        runTest {
            val fake = hub(dispatcher = StandardTestDispatcher(testScheduler))
            val keys = FakeKeys()
            val store = MapStore()
            val model = SshSetupModel(fake.client, keys, PhoneRecord(store))
            model.check()
            assertEquals(SetupState.Ready, model.state.value)
            val job = launch { model.join("Pixel", PROMPT) }
            runCurrent()
            assertEquals(SetupState.Waiting("123456", "s-phone"), model.state.value)
            assertEquals(listOf(PROMPT), keys.prompts, "one prompt makes the keys")
            assertTrue(keys.handedOut.single().all { it == 0.toByte() }, "the secret is zeroed after it was sent")
            assertEquals(
                """{"name":"Pixel","secret":"BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"}""",
                fake.bodyOf("/pending"),
            )
            advanceTimeBy(POLL_MILLIS + 1)
            assertEquals(SetupState.Waiting("123456", "s-phone"), model.state.value, "still waiting")
            fake.answers["/ssh/unlock"] = OK to JOINED
            advanceTimeBy(POLL_MILLIS + 1)
            job.join()
            assertEquals(SetupState.Joined, model.state.value)
            assertEquals("s-phone", PhoneRecord(store).slotId())
        }

    @Test
    fun aPollWithoutNetworkKeepsWaiting() =
        runTest {
            val fake = hub(dispatcher = StandardTestDispatcher(testScheduler))
            val store = MapStore()
            val model = SshSetupModel(fake.client, FakeKeys(), PhoneRecord(store))
            val job = launch { model.join("Pixel", PROMPT) }
            runCurrent()
            fake.offline = true
            advanceTimeBy(POLL_MILLIS + 1)
            assertEquals(SetupState.Waiting("123456", "s-phone"), model.state.value, "a failed poll only waits longer")
            fake.offline = false
            fake.answers["/ssh/unlock"] = OK to JOINED
            advanceTimeBy(POLL_MILLIS + 1)
            job.join()
            assertEquals(SetupState.Joined, model.state.value)
            assertEquals("s-phone", PhoneRecord(store).slotId())
        }

    @Test
    fun theWaitEndsWhenThePhoneIsNoLongerPending() =
        runTest {
            val model = SshSetupModel(hub(unlock = NOBODY_WAITS).client, FakeKeys(made = true), PhoneRecord(MapStore()))
            model.join("Pixel", PROMPT)
            assertEquals(SetupState.Expired, model.state.value)
        }

    @Test
    fun wipedKeysShowAsGone() =
        runTest {
            val model = SshSetupModel(hub().client, FakeKeys(made = true, gone = true), PhoneRecord(MapStore()))
            model.join("Pixel", PROMPT)
            assertEquals(SetupState.KeysGone, model.state.value)
        }
}
