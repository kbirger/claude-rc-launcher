package io.github.kbirger.clauderc.screens

import io.github.kbirger.clauderc.phone.PhoneRecord
import io.ktor.http.HttpStatusCode
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals

private const val UNLOCK = """{"slots":[{"id":"s-phone","type":"device"}],"pendingPhones":[]}"""

class PhoneCheckTest {
    @Test
    fun theStartCheckFindsAGoneSlotAndGoneKeys() =
        runTest {
            val fake = FakeHub(mutableMapOf("/ssh/unlock" to (HttpStatusCode.OK to UNLOCK)))
            val joined = suspend { PhoneRecord(MapStore()).apply { saveSlot("s-phone") } }
            assertEquals(PhoneCheck.NotJoined, checkPhone(fake.client, FakeKeys(made = true), PhoneRecord(MapStore())))
            val confirmedWhileClosed = PhoneRecord(MapStore()).apply { savePending("s-phone", "Pixel") }
            assertEquals(PhoneCheck.Ok, checkPhone(fake.client, FakeKeys(made = true), confirmedWhileClosed))
            assertEquals("s-phone", confirmedWhileClosed.slotId(), "a slot confirmed while the app was away is adopted")
            assertEquals(PhoneCheck.Ok, checkPhone(fake.client, FakeKeys(made = true), joined()))
            assertEquals(PhoneCheck.KeysGone, checkPhone(fake.client, FakeKeys(made = true, gone = true), joined()))
            fake.answers["/ssh/unlock"] =
                HttpStatusCode.OK to """{"slots":[{"id":"s-pass","type":"passphrase"}],"pendingPhones":[]}"""
            assertEquals(PhoneCheck.SlotGone, checkPhone(fake.client, FakeKeys(made = true), joined()))
        }
}
