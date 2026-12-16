import type { Context } from "hono";

/** The id of the project's Android app (`app/`). */
export const ANDROID_APP_ID = "io.github.kbirger.clauderc";

/**
 * The SHA-256 fingerprints of the keys that sign the project's Android app. CI signs every build with this one key
 * (`APP_DEBUG_KEYSTORE` in the Actions secrets). A fingerprint is public: it names the key, it does not hold it.
 */
export const ANDROID_APP_CERTS = [
  "C9:89:17:89:91:90:3E:64:CB:B8:7B:5A:CB:5E:A2:D5:1A:BE:7E:11:52:EE:00:90:81:EF:A8:5B:CC:12:78:40",
] as const;

/**
 * The Digital Asset Links of the hub. They let the Android app use the hub's passkeys (the vault unlock) in its
 * Dashboard tab. The file is public: Android reads it without a login.
 */
export const assetLinks = (context: Context) =>
  context.json([
    {
      relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
      target: { namespace: "android_app", package_name: ANDROID_APP_ID, sha256_cert_fingerprints: ANDROID_APP_CERTS },
    },
  ]);
