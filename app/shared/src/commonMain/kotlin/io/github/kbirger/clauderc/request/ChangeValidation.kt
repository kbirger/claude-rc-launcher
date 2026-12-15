package io.github.kbirger.clauderc.request

import io.github.kbirger.clauderc.device.DeviceKey
import io.github.kbirger.clauderc.device.deviceId

// The checks of a version 3 device change (change.go, phase 3).

private const val COORDINATE_BYTES = 32

internal fun validateChange(change: DeviceChange) {
    refuseIf(change.nodes.isEmpty(), "nodes is empty")
    refuseIf(change.nodes.any { it.isEmpty() }, "a node name is empty")
    val twice =
        change.nodes
            .groupingBy { it }
            .eachCount()
            .entries
            .firstOrNull { it.value > 1 }
    refuseIf(twice != null, "node ${twice?.key} is in the list twice")
    when (change.op) {
        ChangeOp.DeviceAdd -> validateAdd(change.device)
        ChangeOp.DeviceRemove -> validateRemoval(change.device)
    }
}

private fun validateAdd(device: ChangeDevice) {
    refuseIf(device.name.isNullOrEmpty(), "an add has no name")
    refuseIf(device.approver.isNullOrEmpty(), "an add has no approver")
    val key = device.key ?: throw RequestRefused("an add has no key")
    validateKey(key)
    refuseIf(device.kid != deviceId(key), "kid is not the id of the key")
}

/** A P-256 key with x and y of 32 bytes in base64url. The helper checks that the point is on the curve. */
private fun validateKey(key: DeviceKey) {
    refuseIf(key.kty != "EC" || key.crv != "P-256", "key is not a P-256 key")
    refuseIf(!isBase64Of(key.xCoordinate, COORDINATE_BYTES), "key x is not 32 bytes in base64url")
    refuseIf(!isBase64Of(key.yCoordinate, COORDINATE_BYTES), "key y is not 32 bytes in base64url")
}

private fun validateRemoval(device: ChangeDevice) {
    refuseIf(device.name != null || device.approver != null || device.key != null, "a removal holds only a kid")
    refuseIf(device.kid.isEmpty(), "a removal has no kid")
}
