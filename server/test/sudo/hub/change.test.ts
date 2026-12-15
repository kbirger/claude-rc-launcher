import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  canonicalChange,
  deviceId,
  encodeChange,
  fingerprint,
  sendableText,
  shortFingerprint,
} from "../../../src/sudo/hub/change";
import type { ChangeRequest } from "../../../src/sudo/hub/change";

// The vectors of the Go helper (ruling R2): the helper accepts a change only in this exact form, so the hub must make
// the same bytes. The test reads the file, so that both sides check one source.
const VECTORS = new URL("../../../../elevate/internal/request/testdata/change-vectors.json", import.meta.url);

interface Vector {
  name: string;
  change: ChangeRequest;
  canonical: string;
  nonce: string;
}

const vectors = JSON.parse(readFileSync(VECTORS, "utf8")) as Vector[];

// The key and its fingerprint of TestFingerprintOfAKey in elevate/internal/config/devices_test.go. They are copied, not
// read, because reading Go source is fragile.
const GO_TEST_KEY = {
  crv: "P-256",
  kty: "EC",
  // eslint-disable-next-line id-length -- `x` is the member name that the JWK format defines
  x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
  // eslint-disable-next-line id-length -- `y` is the member name that the JWK format defines
  y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
} as const;
const GO_TEST_FINGERPRINT = "a0a232c2f194a53553cb1310ddbc0821e414b9d7ebfc290b323084d7d1020fe5";

describe("encodeChange", () => {
  test("the vectors hold an add, a removal and a non-ASCII name", () => {
    expect(vectors.map((vector) => vector.change.op)).toContain("device-add");
    expect(vectors.map((vector) => vector.change.op)).toContain("device-remove");
    expect(vectors.some((vector) => vector.canonical.includes("\\u2028"))).toBe(true);
  });

  for (const vector of vectors) {
    test(`makes the bytes of the Go vector "${vector.name}"`, () => {
      expect(canonicalChange(vector.change)).toBe(vector.canonical);
      expect(encodeChange(vector.change)).toBe(vector.nonce);
    });
  }

  test("keeps the field order when the input has another order", () => {
    const [add] = vectors.filter((vector) => vector.change.op === "device-add");
    const { exp, rand, device, nodes, op } = add.change;
    // eslint-disable-next-line id-length -- `v` is the version field of the request format
    const shuffled: ChangeRequest = { exp, rand, device, nodes, op, v: 3 };

    expect(canonicalChange(shuffled)).toBe(add.canonical);
  });

  test("escapes U+2029 like Go, and leaves <, > and & as they are", () => {
    const [add] = vectors.filter((vector) => vector.change.op === "device-add");
    const device = { ...add.change.device, name: "a <b>&" };

    expect(canonicalChange({ ...add.change, device })).toContain('"name":"a\\u2029<b>&"');
  });
});

describe("fingerprint", () => {
  test("is the SHA-256 of the key that the Go helper computes", () => {
    expect(fingerprint(GO_TEST_KEY)).toBe(GO_TEST_FINGERPRINT);
  });

  test("the device id is d- and the first 16 hex characters", () => {
    expect(deviceId(GO_TEST_KEY)).toBe(`d-${GO_TEST_FINGERPRINT.slice(0, 16)}`);
  });

  test("the short form is four groups of four", () => {
    expect(shortFingerprint(GO_TEST_FINGERPRINT)).toBe("a0a2 32c2 f194 a535");
  });

  test("the key of the vectors has the kid of the vectors", () => {
    const [add] = vectors.filter((vector) => vector.change.op === "device-add");
    const { device } = add.change;

    expect("key" in device && deviceId(device.key)).toBe(device.kid);
  });
});

describe("sendableText", () => {
  test("accepts plain and non-ASCII text", () => {
    expect(sendableText("Kirill’s Pixel Café")).toBe(true);
  });

  test("refuses control characters, DEL and a lone surrogate", () => {
    for (const text of ["a\nb", "a\u0000", "tab\t", "del\u007f", "x\ud800y", "\udc00"]) {
      expect(sendableText(text)).toBe(false);
    }
  });
});
