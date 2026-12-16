package io.github.kbirger.clauderc.screens

import io.github.kbirger.clauderc.phone.PhoneRecord
import io.github.kbirger.clauderc.ssh.SshGrant
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

private val OK = HttpStatusCode.OK
private const val GRANTS =
    """[{"id":"g1","nodeId":"aihub","targetId":"t1","minutes":30,"reason":"deploy","state":"pending"},""" +
        """{"id":"g2","nodeId":"aihub","targetId":"t1","minutes":30,"state":"active"},""" +
        """{"id":"g3","nodeId":"kirhub","targetId":"t2","minutes":0,"state":"pending",""" +
        """"maintenance":{"kind":"sources"}}]"""
private const val SECRET = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"
private const val UNLOCK_JSON = """"unlock":{"method":"device","slotId":"s-phone","secret":"$SECRET"}"""
private const val UNLOCK = """{"slots":[{"id":"s-phone","type":"device"}],"pendingPhones":[]}"""

private fun hub(): FakeHub =
    FakeHub(
        mutableMapOf(
            "/ssh/grants" to (OK to GRANTS),
            "/ssh/grants/g1/approve" to (OK to "{}"),
            "/ssh/grants/g3/approve" to (OK to "{}"),
            "/ssh/unlock" to (OK to UNLOCK),
        ),
    )

private suspend fun joinedPhone(): PhoneRecord = PhoneRecord(MapStore()).apply { saveSlot("s-phone") }

class RequestsModelTest {
    @Test
    fun theListHoldsOnlyTheGrantsThatWait() =
        runTest {
            val model = RequestsModel(hub().client, FakeKeys(made = true), joinedPhone())
            model.refresh()
            val grants = (model.state.value as RequestsState.Loaded).grants
            assertEquals(listOf("g1", "g3"), grants.map { it.id })
            assertEquals(SshGrant("g1", "aihub", "t1", 30, "deploy", maintenance = false), grants.first())
            assertTrue(grants.last().maintenance)
        }

    @Test
    fun anApprovalSendsTheDeviceUnlockAndTheMinutes() =
        runTest {
            val fake = hub()
            val keys = FakeKeys(made = true)
            val model = RequestsModel(fake.client, keys, joinedPhone())
            model.refresh()
            val grant = (model.state.value as RequestsState.Loaded).grants.first()
            assertEquals(ApproveResult.Approved, model.approve(grant, 60, PROMPT))
            assertEquals(
                """{$UNLOCK_JSON,"minutes":60}""",
                fake.bodyOf("/g1/approve"),
            )
            assertTrue(keys.handedOut.single().all { it == 0.toByte() }, "the secret is zeroed after the call")
        }

    @Test
    fun aMaintenanceGrantHasNoMinutes() =
        runTest {
            val fake = hub()
            val model = RequestsModel(fake.client, FakeKeys(made = true), joinedPhone())
            model.approve(SshGrant("g3", "kirhub", "t2", 0, null, maintenance = true), 60, PROMPT)
            assertEquals(
                """{$UNLOCK_JSON}""",
                fake.bodyOf("/g3/approve"),
            )
        }

    @Test
    fun aPhoneWithoutASlotOrKeysCannotApprove() =
        runTest {
            val grant = SshGrant("g1", "aihub", "t1", 30, null, maintenance = false)
            assertEquals(
                ApproveResult.NoSlot,
                RequestsModel(hub().client, FakeKeys(made = true), PhoneRecord(MapStore())).approve(grant, 30, PROMPT),
            )
            assertEquals(
                ApproveResult.KeysGone,
                RequestsModel(
                    hub().client,
                    FakeKeys(made = true, gone = true),
                    joinedPhone(),
                ).approve(grant, 30, PROMPT),
            )
        }

    @Test
    fun aWrongUnlockKeepsTheHubsText() =
        runTest {
            val fake = hub()
            fake.answers["/ssh/grants/g1/approve"] = HttpStatusCode.Forbidden to """{"error":"the unlock is wrong"}"""
            val grant = SshGrant("g1", "aihub", "t1", 30, null, maintenance = false)
            assertEquals(
                ApproveResult.Failed("the unlock is wrong"),
                RequestsModel(fake.client, FakeKeys(made = true), joinedPhone()).approve(grant, 30, PROMPT),
            )
        }

    @Test
    fun anEndedLoginOffersToLogInAgain() =
        runTest {
            val fake = hub()
            fake.answers["/ssh/grants"] = HttpStatusCode.Unauthorized to """{"error":"login"}"""
            val model = RequestsModel(fake.client, FakeKeys(made = true), joinedPhone())
            model.refresh()
            assertEquals(RequestsState.LoginNeeded, model.state.value)
        }

    @Test
    fun theStartCheckFindsAGoneSlotAndGoneKeys() =
        runTest {
            val fake = hub()
            assertEquals(PhoneCheck.NotJoined, checkPhone(fake.client, FakeKeys(made = true), PhoneRecord(MapStore())))
            val confirmedWhileClosed = PhoneRecord(MapStore()).apply { savePending("s-phone", "Pixel") }
            assertEquals(PhoneCheck.Ok, checkPhone(fake.client, FakeKeys(made = true), confirmedWhileClosed))
            assertEquals("s-phone", confirmedWhileClosed.slotId(), "a slot confirmed while the app was away is adopted")
            assertEquals(PhoneCheck.Ok, checkPhone(fake.client, FakeKeys(made = true), joinedPhone()))
            assertEquals(
                PhoneCheck.KeysGone,
                checkPhone(fake.client, FakeKeys(made = true, gone = true), joinedPhone()),
            )
            fake.answers["/ssh/unlock"] = OK to """{"slots":[{"id":"s-pass","type":"passphrase"}],"pendingPhones":[]}"""
            assertEquals(PhoneCheck.SlotGone, checkPhone(fake.client, FakeKeys(made = true), joinedPhone()))
        }
}
