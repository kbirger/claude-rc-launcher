package io.github.kbirger.clauderc.screens

import io.github.kbirger.clauderc.ssh.SshGrant
import kotlin.test.Test
import kotlin.test.assertEquals

class ScreenTextTest {
    @Test
    fun theMinutesOfferTheRequestAndCommonLengthsUnderTheCap() {
        assertEquals(listOf(15, 30, 60, 240), minuteChoices(30))
        assertEquals(listOf(15, 60, 240), minuteChoices(60))
        assertEquals(listOf(15, 60, 240), minuteChoices(900))
    }

    @Test
    fun aGrantTitleShowsHiddenCharactersOfTheHubAsEscapes() {
        val grant = SshGrant("g1", "ai‮hub", "t\n1", 30, null, maintenance = false)
        assertEquals("SSH to t\\n1 from ai\\u202ehub", grantTitle(grant))
        assertEquals("Maintenance of t from n", grantTitle(SshGrant("g2", "n", "t", 0, null, maintenance = true)))
    }
}
