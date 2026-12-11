package config

// The admin accounts of a Windows node. They may own and write the program, its folders and the folders of PATH.
const (
	SidSystem           = "S-1-5-18"
	SidAdministrators   = "S-1-5-32-544"
	SidTrustedInstaller = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
)

// configOwners may own the config file: TrustedInstaller owns system files, but the installer never makes it the
// owner of the config.
var configOwners = []string{SidSystem, SidAdministrators}
