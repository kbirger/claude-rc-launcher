# UnifiedPush through FCM: spike

Throwaway code for task 1 of `docs/superpowers/plans/2026-12-15-android-approver-app.md`. It is removed before the
spike's PR merges; only the result doc stays.

The app registers with the embedded FCM distributor under a fixed VAPID public key, shows the Web Push subscription,
and posts a notification for each message. The sender is the hub's own `web-push` package.
