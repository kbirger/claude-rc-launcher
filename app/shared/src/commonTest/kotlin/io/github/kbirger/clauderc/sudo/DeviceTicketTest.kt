package io.github.kbirger.clauderc.sudo

import io.github.kbirger.clauderc.device.DeviceKey
import io.github.kbirger.clauderc.device.deviceId
import kotlin.test.Test
import kotlin.test.assertEquals

// A ticket that `ticketFor` of scripts/dev/sudo-device-sign.ts made for a fixed key, nonce, approver and time. The
// signature differs on each run (ES256), so the test compares the signed part: header and claims.
private val SCRIPT_KEY =
    DeviceKey(
        "P-256",
        "EC",
        "Jb4e7Qx3IT-eqYpZFMvUb7nZteOIS24aAMr5A9OzOFQ",
        "EfWQCo7pRdirAo1LWHO0SiR0GMOuV62BmAp2FyFoBQY",
    )
private const val SCRIPT_NONCE =
    "eyJ2IjoxLCJub2RlIjoiYWlodWIiLCJ1c2VyIjoiYWxpY2UiLCJydW5hcyI6InJvb3QiLCJjd2QiOiIvaG9tZS9hbGljZSIs" +
        "ImFyZ3YiOlsiL3Vzci9iaW4vYXB0LWdldCIsImluc3RhbGwiLCIteSIsImpxIl0sInJhbmQiOiJNREV5TXpRMU5qYzRPV0Zp" +
        "WTJSbFpnIiwiZXhwIjoxNzAwMDAwMzAwfQ"
private const val SCRIPT_TICKET =
    "eyJhbGciOiJFUzI1NiIsImtpZCI6ImQtZmU1M2ZiYTEyN2E2NGNhNSJ9.eyJpc3MiOiJjbGF1ZGUtcmMtZGV2aWNlIiwiYXV" +
        "kIjoiY2xhdWRlLXJjLWVsZXZhdGUiLCJzdWIiOiJhbGljZSIsIm5vbmNlIjoiZXlKMklqb3hMQ0p1YjJSbElqb2lZV2xvZFd" +
        "JaUxDSjFjMlZ5SWpvaVlXeHBZMlVpTENKeWRXNWhjeUk2SW5KdmIzUWlMQ0pqZDJRaU9pSXZhRzl0WlM5aGJHbGpaU0lzSW1" +
        "GeVozWWlPbHNpTDNWemNpOWlhVzR2WVhCMExXZGxkQ0lzSW1sdWMzUmhiR3dpTENJdGVTSXNJbXB4SWwwc0luSmhibVFpT2l" +
        "KTlJFVjVUWHBSTVU1cVl6UlBWMFpwV1RKU2JGcG5JaXdpWlhod0lqb3hOekF3TURBd016QXdmUSIsImlhdCI6MTcwMDAwMDA" +
        "wMCwiZXhwIjoxNzAwMDAwMzAwfQ.bInpSyZxeFUPVzjFv9Q1jLNKOsjf1NPJpsdtPnNDQ4ITxHZ77kZISFnr_fVMIyO-Ky61" +
        "7Ld6RQazl_Aj-ss6qg"

class DeviceTicketTest {
    @Test
    fun theSignedPartIsTheOneOfTheTestSignerScript() {
        val kid = deviceId(SCRIPT_KEY)
        assertEquals("d-fe53fba127a64ca5", kid)
        val input = ticketSigningInput(TicketClaims(kid, "alice", SCRIPT_NONCE, 1_700_000_000L))
        assertEquals(SCRIPT_TICKET.substringBeforeLast('.'), input)
    }

    @Test
    fun theTicketAddsTheSignatureInBase64url() {
        val ticket = ticketOf("a.b", ByteArray(64) { 0xff.toByte() })
        assertEquals("a.b." + "_".repeat(85) + "w", ticket)
    }
}
