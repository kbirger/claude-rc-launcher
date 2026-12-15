package io.github.kbirger.clauderc.request

import kotlin.io.encoding.Base64

// The field checks of the Go helper (Validate in elevate/internal/request), with its texts, so that the app refuses
// what the helper refuses.

/** The longest life of a sudo request in seconds (MaxLifetime). */
const val MAX_REQUEST_LIFETIME = 600L

/** The longest life of a device change in seconds (MaxChangeLifetime): an offline node gets it when it comes back. */
const val MAX_CHANGE_LIFETIME = 86400L

private const val RAND_BYTES = 16
private val STRICT_BASE64URL = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT)

internal fun validate(
    request: DecodedRequest,
    nowSeconds: Long,
) {
    when (request) {
        is LinuxSudoRequest -> validateLinux(request)
        is WindowsSudoRequest -> validateWindows(request)
        is DeviceChange -> validateChange(request)
    }
    val lifetime = if (request is DeviceChange) MAX_CHANGE_LIFETIME else MAX_REQUEST_LIFETIME
    validateRandAndLife(request, nowSeconds, lifetime)
}

private fun validateLinux(request: LinuxSudoRequest) {
    refuseIf(request.argv.isEmpty(), "argv is empty")
    refuseIf(!request.argv[0].startsWith("/"), "argv[0] is not an absolute path")
    refuseIf(!request.cwd.startsWith("/"), "cwd is not an absolute path")
}

private fun validateRandAndLife(
    request: DecodedRequest,
    nowSeconds: Long,
    lifetime: Long,
) {
    refuseIf(!isBase64Of(request.rand, RAND_BYTES), "rand is not 16 bytes in base64url")
    refuseIf(request.exp <= nowSeconds, "request is expired")
    refuseIf(request.exp > nowSeconds + lifetime, "exp is more than $lifetime seconds ahead")
}

internal fun isBase64Of(
    text: String,
    size: Int,
): Boolean = runCatching { STRICT_BASE64URL.decode(text) }.getOrNull()?.size == size

internal fun refuseIf(
    refused: Boolean,
    message: String,
) {
    if (refused) {
        throw RequestRefused(message)
    }
}
