package main

import (
	"os"
	"os/user"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
)

// newApp builds the helper of a Linux node with the parts that reach the machine. "run" runs as root through a
// sudoers line.
func newApp() app {
	paths := config.Paths{Config: "/etc/claude-rc/elevate.json", Used: "/var/lib/claude-rc-elevate"}
	run := linuxRunMode{
		paths: paths,
		host: linuxExecHost{
			rule:       posixPathRule{files: linuxFileSystem{}},
			lookupUser: user.Lookup,
			shell:      lookupShell,
			exec:       startApproved,
		},
		audit:        syslogAudit{},
		geteuid:      os.Geteuid,
		getenv:       os.Getenv,
		lookupCaller: user.Lookup,
		now:          time.Now,
	}
	return app{paths: paths, buildRequest: buildRequest, modes: map[string]mode{"run": run.command}}
}
