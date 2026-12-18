#!/usr/bin/env bash
# Builds the Android app's release APK, signed with the app's release key, into dist/claude-rc-app.apk. Run it before
# compile-binaries.sh, which writes SHA256SUMS over all of dist/. Environment: RELEASE_TAG, RUNNER_TEMP and the
# repository secrets ANDROID_KEYSTORE (the PKCS12 keystore in base64), ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS
# and ANDROID_KEY_PASSWORD. Without the keystore it prints a notice and builds nothing: the release has no app then.
set -eo pipefail

if [ -z "$ANDROID_KEYSTORE" ]; then
  echo "::notice::The repository has no Android signing key (ANDROID_KEYSTORE): this release has no Android app."
  exit 0
fi

# v1.2.3 or v1.2.3-rc.1: the version name is the tag without v, the version code grows with each release.
version="${RELEASE_TAG#v}"
IFS=. read -r major minor patch <<< "${version%%-*}"
export APP_VERSION_NAME="$version"
export APP_VERSION_CODE=$(( major * 1000000 + minor * 1000 + patch ))

keystore="$RUNNER_TEMP/release.keystore"
trap 'rm -f "$keystore"' EXIT
printf '%s' "$ANDROID_KEYSTORE" | base64 -d > "$keystore"
export ANDROID_KEYSTORE_FILE="$keystore"

# Maven Central sometimes answers 429 to the runners: try the build up to three times.
for attempt in 1 2 3; do
  (cd app && ./gradlew --no-daemon assembleRelease) && break
  [ "$attempt" = 3 ] && exit 1
  sleep 30
done

mkdir -p dist
cp app/androidApp/build/outputs/apk/release/androidApp-release.apk dist/claude-rc-app.apk
