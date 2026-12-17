package config

import "testing"

// testKey is the P-256 example key of RFC 7515 appendix A.3, public part only.
var testKey = DeviceKey{
	Crv: "P-256",
	Kty: "EC",
	X:   "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
	Y:   "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
}

// testKeyFingerprint is the SHA-256 of {"crv":"P-256","kty":"EC","x":"…","y":"…"}, computed with sha256sum.
const testKeyFingerprint = "a0a232c2f194a53553cb1310ddbc0821e414b9d7ebfc290b323084d7d1020fe5"

func TestFingerprintOfAKey(t *testing.T) {
	if got := Fingerprint(testKey); got != testKeyFingerprint {
		t.Fatalf("Fingerprint = %s, want %s", got, testKeyFingerprint)
	}
}

func TestDeviceIDIsPrefixAndFirstSixteenChars(t *testing.T) {
	if got, want := DeviceID(testKey), "d-"+testKeyFingerprint[:16]; got != want {
		t.Fatalf("DeviceID = %s, want %s", got, want)
	}
}

func TestShortFingerprintGroupsFourChars(t *testing.T) {
	if got, want := ShortFingerprint(testKeyFingerprint), "a0a2 32c2 f194 a535"; got != want {
		t.Fatalf("ShortFingerprint = %q, want %q", got, want)
	}
}

func TestShortFingerprintOfAShortInput(t *testing.T) {
	if got := ShortFingerprint("abc"); got != "abc" {
		t.Fatalf("ShortFingerprint = %q, want abc", got)
	}
}

func TestFindDevice(t *testing.T) {
	device := Device{Kid: DeviceID(testKey), Name: "phone", Key: testKey}
	cfg := Config{Devices: []Device{device}}
	if got, ok := cfg.FindDevice(device.Kid); !ok || got.Name != "phone" {
		t.Fatalf("FindDevice = %+v, %v", got, ok)
	}
	if _, ok := cfg.FindDevice("d-0000000000000000"); ok {
		t.Fatal("FindDevice found an unknown kid")
	}
}

func TestHasAuthentik(t *testing.T) {
	if (Config{Devices: []Device{{}}}).HasAuthentik() {
		t.Fatal("a config with only devices has no authentik")
	}
	full := Config{Issuer: "https://auth.test/", ClientID: "rc", Keys: []JWK{{Kid: "k1"}}, Approvers: []string{"kir"}}
	if !full.HasAuthentik() {
		t.Fatal("a config with all authentik fields has authentik")
	}
	// Without an approver no authentik token can pass, so authentik is no signer of the node.
	noApprovers := full
	noApprovers.Approvers = nil
	if noApprovers.HasAuthentik() {
		t.Fatal("a config with no approvers has no authentik")
	}
}

func TestCheckDeviceKeyRefusesBadKeys(t *testing.T) {
	cases := map[string]DeviceKey{
		"wrong curve":    {Crv: "P-384", Kty: "EC", X: testKey.X, Y: testKey.Y},
		"wrong type":     {Crv: "P-256", Kty: "RSA", X: testKey.X, Y: testKey.Y},
		"x not base64":   {Crv: "P-256", Kty: "EC", X: "***", Y: testKey.Y},
		"y too short":    {Crv: "P-256", Kty: "EC", X: testKey.X, Y: "AA"},
		"not on a curve": {Crv: "P-256", Kty: "EC", X: testKey.Y, Y: testKey.Y},
	}
	for name, key := range cases {
		t.Run(name, func(t *testing.T) {
			if err := CheckDeviceKey(key); err == nil {
				t.Fatal("want an error")
			}
		})
	}
	if err := CheckDeviceKey(testKey); err != nil {
		t.Fatalf("a good key: %v", err)
	}
}
