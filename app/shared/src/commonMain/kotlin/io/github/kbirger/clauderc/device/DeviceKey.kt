package io.github.kbirger.clauderc.device

import io.github.kbirger.clauderc.request.jsonObject
import io.github.kbirger.clauderc.request.jsonString

/** The public key of a signer device, a P-256 JWK. Phase 3 pins it on each node. */
data class DeviceKey(
    val crv: String,
    val kty: String,
    val xCoordinate: String,
    val yCoordinate: String,
) {
    /** `{"crv","kty","x","y"}` in this order without spaces, as the helper and the hub write it. */
    fun canonical(): String =
        jsonObject(
            "crv" to jsonString(crv),
            "kty" to jsonString(kty),
            "x" to jsonString(xCoordinate),
            "y" to jsonString(yCoordinate),
        )
}
