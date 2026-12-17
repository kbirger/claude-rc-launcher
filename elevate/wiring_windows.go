package main

import (
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"github.com/claude-rc-launcher/elevate/internal/platform/winhost"
)

// newApp builds the helper of a Windows node with the parts that reach the machine. "serve" runs the elevate service.
// "filter-path" keeps the folders of a PATH list that pass the path rule, for install.ps1.
func newApp() app {
	paths := config.Paths{
		Config: `C:\ProgramData\claude-rc-elevate\elevate.json`,
		Used:   `C:\ProgramData\claude-rc-elevate\used`,
	}
	files := winhost.Win32FileSystem{}
	rule := winhost.ACLPathRule{Files: files}
	server := winhost.ElevateServer{
		Paths: paths,
		Rule:  rule,
		Audit: winhost.EventLogAudit{Source: winhost.EventSource},
		NewLauncher: func(path string) winhost.Launcher {
			return winhost.JobObjectLauncher{Files: files, Path: path}
		},
		Now: time.Now,
	}
	devicesAdmin := winhost.DevicesAdmin{
		Ops:     winhost.DeviceOps{Paths: paths, Audit: server.Audit, Now: time.Now},
		IsAdmin: winhost.IsAdministrator,
	}
	return app{
		configPath:   paths.Config,
		buildRequest: winhost.WindowsRequests{Files: files}.Build,
		modes: map[string]mode{
			"serve":       server.Mode,
			"filter-path": winhost.PathFilter{Rule: rule}.Mode,
			"devices":     devicesAdmin.Mode,
		},
	}
}
