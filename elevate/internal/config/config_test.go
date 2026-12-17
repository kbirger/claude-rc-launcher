package config

import (
	"reflect"
	"strings"
	"testing"
)

// configWithAccounts is a valid configuration with the given JSON for accounts.
func configWithAccounts(accounts string) []byte {
	return []byte(`{"node":"kirstation4","issuer":"https://auth.test/app/","clientId":"rc",` +
		`"keys":[{"kid":"k1","kty":"EC","crv":"P-256","x":"AA","y":"AA"}],"accounts":` + accounts + `}`)
}

func TestParseConfigReadsAccounts(t *testing.T) {
	cfg, err := parseConfig(configWithAccounts(`[{"name":"KIRSTATION4\\kir","sid":"S-1-5-21-1-2-3-1001"}]`))
	if err != nil {
		t.Fatalf("parseConfig: %v", err)
	}
	want := Account{Name: `KIRSTATION4\kir`, SID: "S-1-5-21-1-2-3-1001"}
	if len(cfg.Accounts) != 1 || cfg.Accounts[0] != want {
		t.Fatalf("accounts = %+v, want [%+v]", cfg.Accounts, want)
	}
}

// deviceJSON is the JSON of a device with the given kid and the test key.
func deviceJSON(kid string) string {
	return `{"kid":"` + kid + `","name":"phone","approver":"kir","key":{"crv":"P-256","kty":"EC","x":"` + testKey.X +
		`","y":"` + testKey.Y + `"},"addedAt":100,"changedAt":200}`
}

func TestParseConfigWithOnlyDevices(t *testing.T) {
	data := `{"node":"n","devices":[` + deviceJSON(DeviceID(testKey)) + `],"removed":[{"kid":"d-1","at":5}]}`
	cfg, err := parseConfig([]byte(data))
	if err != nil {
		t.Fatalf("parseConfig: %v", err)
	}
	device, found := cfg.FindDevice(DeviceID(testKey))
	want := Device{Kid: DeviceID(testKey), Name: "phone", Approver: "kir", Key: testKey, AddedAt: 100, ChangedAt: 200}
	if !found || device != want {
		t.Fatalf("device = %+v, %v", device, found)
	}
	if !reflect.DeepEqual(cfg.Removed, []Removed{{Kid: "d-1", At: 5}}) || cfg.HasAuthentik() {
		t.Fatalf("cfg = %+v", cfg)
	}
}

func TestParseConfigRefusesBadSigners(t *testing.T) {
	good := deviceJSON(DeviceID(testKey))
	badCurve := strings.Replace(good, `"P-256"`, `"P-384"`, 1)
	cases := map[string]struct{ data, message string }{
		"partial authentik": {`{"node":"n","issuer":"https://auth.test/","devices":[` + good + `]}`,
			"config: the authentik fields are all or none"},
		"no keys":   {`{"node":"n","issuer":"https://auth.test/","clientId":"rc"}`, "config: the authentik fields are all or none"},
		"no signer": {`{"node":"n"}`, "config: no signer"},
		"same kid":  {`{"node":"n","devices":[` + good + `,` + good + `]}`, "config: two devices have the kid " + DeviceID(testKey)},
		"wrong kid": {`{"node":"n","devices":[` + deviceJSON("d-0000000000000000") + `]}`,
			"config: device d-0000000000000000 has a kid that is not the ID of its key"},
		"not P-256": {`{"node":"n","devices":[` + badCurve + `]}`, "config: device " + DeviceID(testKey) + ": the key is not P-256"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := parseConfig([]byte(tc.data))
			if err == nil || !strings.Contains(err.Error(), tc.message) {
				t.Fatalf("err = %v, want %q", err, tc.message)
			}
		})
	}
}

func TestParseConfigAuthentikAndDevicesTogether(t *testing.T) {
	data := `{"node":"n","issuer":"https://auth.test/","clientId":"rc","approvers":["kir"],` +
		`"keys":[{"kid":"k1","kty":"EC","crv":"P-256","x":"AA","y":"AA"}],"devices":[` + deviceJSON(DeviceID(testKey)) + `]}`
	cfg, err := parseConfig([]byte(data))
	if err != nil || !cfg.HasAuthentik() || len(cfg.Devices) != 1 {
		t.Fatalf("parseConfig = %+v, %v", cfg, err)
	}
}

func TestParseConfigWithoutAccounts(t *testing.T) {
	cfg, err := parseConfig(configWithAccounts(`[]`))
	if err != nil || len(cfg.Accounts) != 0 {
		t.Fatalf("parseConfig = %+v, %v", cfg.Accounts, err)
	}
}

func TestParseConfigRefusesBadAccounts(t *testing.T) {
	cases := map[string]struct{ accounts, message string }{
		"empty SID":   {`[{"name":"kir","sid":""}]`, "config: account kir has no SID"},
		"missing SID": {`[{"name":"kir"}]`, "config: account kir has no SID"},
		"empty name":  {`[{"name":"","sid":"S-1-5-21-1-2-3-1001"}]`, "config: an account has no name"},
		"not a SID":   {`[{"name":"kir","sid":"kir"}]`, "config: account kir has a SID of a bad form"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := parseConfig(configWithAccounts(tc.accounts))
			if err == nil || !strings.Contains(err.Error(), tc.message) {
				t.Fatalf("err = %v, want %q", err, tc.message)
			}
		})
	}
}
