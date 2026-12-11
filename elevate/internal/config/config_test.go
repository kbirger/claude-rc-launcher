package config

import (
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
