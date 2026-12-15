package io.github.kbirger.clauderc.connect

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs

class HubAddressTest {
    @Test
    fun anHttpsAddressKeepsItsOriginWithoutTheTrailingSlash() {
        assertEquals(HubAddress.Valid("https://rc.example.com"), parseHubAddress(" https://rc.example.com/ "))
        assertEquals(HubAddress.Valid("https://rc.example.com:8443"), parseHubAddress("https://rc.example.com:8443"))
    }

    @Test
    fun aBareHostGetsHttps() {
        assertEquals(HubAddress.Valid("https://rc.example.com"), parseHubAddress("rc.example.com"))
    }

    @Test
    fun plainHttpAPathAndAnEmptyAddressAreRefused() {
        assertIs<HubAddress.Invalid>(parseHubAddress("http://rc.example.com"))
        assertIs<HubAddress.Invalid>(parseHubAddress("https://rc.example.com/settings"))
        assertIs<HubAddress.Invalid>(parseHubAddress("   "))
        assertIs<HubAddress.Invalid>(parseHubAddress("https://user@rc.example.com"))
    }
}
