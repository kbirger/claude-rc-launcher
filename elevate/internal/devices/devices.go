// Package devices applies the changes of the pinned device signers of a node: an approved version 3 change, the local
// removal by root, and the list of signers. The functions are pure: they take a config and return the new one. The
// modes of each platform load, claim the ticket number, write the audit line and save.
package devices

import (
	"errors"
	"slices"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
)

// Result is what an applied change did.
type Result string

const (
	// Applied means the change altered the pinned devices.
	Applied Result = "applied"
	// Already means the node had the wanted state: the key was there, or the device was gone.
	Already Result = "already"
)

// removedKeep is how long a Removed entry stays, in seconds. A change is at most this old when it arrives.
const removedKeep = request.MaxChangeLifetime

var (
	errNewerChange = errors.New("a newer change of this device was applied")
	errNoSigner    = errors.New("the node would have no signer")
	errNoKey       = errors.New("the change has no key")
)

// Apply applies an approved change to cfg and returns the new config; cfg itself is not changed. Decision 12 comes
// first: a change that is not newer (by its token iat) than the last change of that kid is refused, whatever the
// result would be. An add of a key that is there and a removal of one that is gone give Already, and still record the
// time. A removal that would leave no signer is refused. Removed entries older than a day are dropped.
func Apply(cfg config.Config, checked ticket.CheckedChange, now time.Time) (config.Config, Result, error) {
	kid := checked.Change.Device.Kid
	if changedAt, known := lastChange(cfg, kid); known && checked.Iat <= changedAt {
		return config.Config{}, "", errNewerChange
	}
	next := cfg
	next.Devices, next.Removed = slices.Clone(cfg.Devices), slices.Clone(cfg.Removed)
	var result Result
	var err error
	if checked.Change.Op == request.OpDeviceAdd {
		next, result, err = addDevice(next, checked)
	} else {
		next, result, err = removeDevice(next, kid, checked.Iat)
	}
	if err != nil {
		return config.Config{}, "", err
	}
	next.Removed = slices.DeleteFunc(next.Removed, func(removed config.Removed) bool {
		return removed.At < now.Unix()-removedKeep
	})
	return next, result, nil
}

// lastChange returns the time of the newest change of kid that the config remembers: the ChangedAt of the device or
// the At of its Removed entry.
func lastChange(cfg config.Config, kid string) (int64, bool) {
	var newest int64
	known := false
	if device, ok := cfg.FindDevice(kid); ok {
		newest, known = device.ChangedAt, true
	}
	for _, removed := range cfg.Removed {
		if removed.Kid == kid && (!known || removed.At > newest) {
			newest, known = removed.At, true
		}
	}
	return newest, known
}

// addDevice adds the device of the change, or only moves its ChangedAt when its key is already there. An add
// clears the Removed entry of the kid. cfg must be a copy that this function may change.
func addDevice(cfg config.Config, checked ticket.CheckedChange) (config.Config, Result, error) {
	device := checked.Change.Device
	cfg.Removed = slices.DeleteFunc(cfg.Removed, func(removed config.Removed) bool { return removed.Kid == device.Kid })
	for index := range cfg.Devices {
		if cfg.Devices[index].Kid == device.Kid {
			cfg.Devices[index].ChangedAt = checked.Iat
			return cfg, Already, nil
		}
	}
	if device.Key == nil {
		return config.Config{}, "", errNoKey
	}
	cfg.Devices = append(cfg.Devices, config.Device{
		Kid: device.Kid, Name: device.Name, Approver: device.Approver, Key: *device.Key,
		AddedAt: checked.Iat, ChangedAt: checked.Iat,
	})
	return cfg, Applied, nil
}

// removeDevice removes kid and records the time of the removal. A kid that is not there gives Already and is still
// recorded. cfg must be a copy that this function may change.
func removeDevice(cfg config.Config, kid string, at int64) (config.Config, Result, error) {
	kept := slices.DeleteFunc(slices.Clone(cfg.Devices), func(device config.Device) bool { return device.Kid == kid })
	result := Applied
	if len(kept) == len(cfg.Devices) {
		result = Already
	} else if len(kept) == 0 && !cfg.HasAuthentik() {
		return config.Config{}, "", errNoSigner
	}
	cfg.Devices = kept
	cfg.Removed = append(slices.DeleteFunc(cfg.Removed, func(removed config.Removed) bool { return removed.Kid == kid }),
		config.Removed{Kid: kid, At: at})
	return cfg, result, nil
}

// Remove is the local removal by root: it removes kid and records now as the time of the removal. It refuses a kid
// that is not pinned and a removal that would leave no signer.
func Remove(cfg config.Config, kid string, now time.Time) (config.Config, error) {
	if _, ok := cfg.FindDevice(kid); !ok {
		return config.Config{}, errors.New("no device with the kid " + kid)
	}
	next := cfg
	next.Devices, next.Removed = slices.Clone(cfg.Devices), slices.Clone(cfg.Removed)
	next, _, err := removeDevice(next, kid, now.Unix())
	return next, err
}

// Signers is what a node reports as its signers.
type Signers struct {
	Authentik bool           `json:"authentik"`
	Issuer    string         `json:"issuer,omitempty"`
	Devices   []ListedDevice `json:"devices"`
}

// ListedDevice is one pinned device in Signers. Fingerprint is the full lowercase hex fingerprint of its key.
type ListedDevice struct {
	Kid         string `json:"kid"`
	Name        string `json:"name"`
	Approver    string `json:"approver"`
	Fingerprint string `json:"fingerprint"`
}

// List returns the signers of cfg. Devices is an empty list, not null, when there is none.
func List(cfg config.Config) Signers {
	signers := Signers{Authentik: cfg.HasAuthentik(), Devices: make([]ListedDevice, 0, len(cfg.Devices))}
	if signers.Authentik {
		signers.Issuer = cfg.Issuer
	}
	for _, device := range cfg.Devices {
		signers.Devices = append(signers.Devices, ListedDevice{
			Kid: device.Kid, Name: device.Name, Approver: device.Approver, Fingerprint: config.Fingerprint(device.Key),
		})
	}
	return signers
}
