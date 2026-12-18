package io.github.kbirger.clauderc.device

import kotlin.test.Test
import kotlin.test.assertEquals

private val KEY =
    DeviceKey(
        crv = "P-256",
        kty = "EC",
        xCoordinate = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
        yCoordinate = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI",
    )

class FingerprintTest {
    // The kid is the one of the phase 3 change vectors, which the hub's devicekey.ts and the Go helper compute too.
    @Test
    fun theIdOfAFixedKeyIsTheOneOfTheHubAndTheHelper() {
        assertEquals("d-90e14ac6325d3aa2", deviceId(KEY))
        assertEquals(64, fingerprint(KEY).length)
        assertEquals(true, fingerprint(KEY).startsWith("90e14ac6325d3aa2"))
    }

    @Test
    fun theShortFingerprintIsFourGroupsOfFour() {
        assertEquals("90e1 4ac6 325d 3aa2", shortFingerprint(fingerprint(KEY)))
        assertEquals("abcd ef", shortFingerprint("abcdef"))
    }

    @Test
    fun theKeyIsHashedInTheCanonicalOrder() {
        assertEquals(
            """{"crv":"P-256","kty":"EC",""" +
                """"x":"${KEY.xCoordinate}","y":"${KEY.yCoordinate}"}""",
            KEY.canonical(),
        )
    }
}
