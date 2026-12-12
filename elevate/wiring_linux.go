package main

import (
	"os"
	"os/user"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/platform/linuxhost"
)

// newApp builds the helper of a Linux node with the parts that reach the machine. "run" runs as root through a
// sudoers line.
func newApp() app {
	paths := config.Paths{Config: "/etc/claude-rc/elevate.json", Used: "/var/lib/claude-rc-elevate"}
	run := linuxhost.RunMode{
		Paths: paths,
		Host: linuxhost.LinuxExecHost{
			Rule:       linuxhost.PosixPathRule{Files: linuxhost.LinuxFileSystem{}},
			LookupUser: user.Lookup,
			Shell:      linuxhost.LookupShell,
			Exec:       linuxhost.StartApproved,
		},
		Audit:        linuxhost.SyslogAudit{},
		Geteuid:      os.Geteuid,
		Getenv:       os.Getenv,
		LookupCaller: user.Lookup,
		Now:          time.Now,
	}
	return app{configPath: paths.Config, buildRequest: linuxhost.BuildRequest, modes: map[string]mode{"run": run.Command}}
}
