# Spike: UnifiedPush through FCM with the hub's Web Push

Date: 2026-12-15. Task 1 of [the approver app plan](../plans/2026-12-15-android-approver-app.md). Result: **it works,
with no relay and no Firebase project.** Decision 8 of [the spec](../specs/2026-12-15-android-approver-app-design.md)
stands as written.

## What was tested

- A throwaway Android app (Kotlin, minimum API 30, target API 36) with `org.unifiedpush.android:connector:3.3.6` and
  `org.unifiedpush.android:embedded-fcm-distributor:3.1.0`, and no `google-services.json` or Firebase dependency.
- The app chose itself as the distributor (`UnifiedPush.saveDistributor(context, packageName)`) and registered with a
  fixed VAPID public key. The VAPID key pair was made with the hub's `web-push` package.
- The sender was the hub's own `web-push` package with the hub's options: `TTL` 600, `urgency` high, timeout 10
  seconds, aes128gcm, VAPID. The payload had the shape of `PushMessage` (title, body, url, tag), about 120 bytes.
- The phone: the owner's Android phone with Play Services.

## Results

| Check                                                           | Result                                                                                                                                    |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Registration needs a Firebase project or `google-services.json` | No. The library registers with Play Services over IPC and passes the VAPID key as the sender (read in `C2mRequests.kt`)                   |
| Endpoint                                                        | `https://fcm.googleapis.com/fcm/send/<token>`, with a P-256 `p256dh` and an `auth` secret, the shape that `PushService.subscribe` accepts |
| Send from `web-push` to that endpoint                           | HTTP 201 in about 140 ms, twice                                                                                                           |
| Message with the app open                                       | Arrived, `decrypted=true`, notification shown                                                                                             |
| Message with the app swiped out of recent apps                  | Arrived, notification shown. The owner did not time it; it came within the minute he was watching                                         |

## What the build learned

- The cloud container cannot reach `dl.google.com`, which Gradle needs for the Android plugin and SDK. Android builds
  run in GitHub Actions (`ubuntu-latest`, JDK 17 here, the setup-gradle action). Task 7's CI job works the same way.
- Each CI debug build uses a new debug signing key, so a new build does not install over an older one. The release
  APK's fixed key (spec, settled with the owner) avoids this for users. For test builds, uninstall first, or give the
  CI job a fixed debug key from a repository secret.
- With target API 35 or later, Android draws content under the title bar (edge to edge). The first spike build hid
  its own Register button that way. The real app must handle window insets.

## Not covered

- Doze and battery limits over hours. High-urgency FCM messages are meant to wake a dozing phone, but this was not
  measured. The hand test of task 16 should leave the phone idle for an hour before a request.
- A phone without Play Services. There the connector offers other distributors (for example ntfy). Not tested.
- Google may change this undocumented path. The fallback stays the relay of the idea doc.

The spike's code was removed after the test. It is in the history of this branch (`spikes/unifiedpush-fcm/` and
`.github/workflows/spike-push.yml`).
