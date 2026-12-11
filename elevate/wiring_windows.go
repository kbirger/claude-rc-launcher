package main

import (
	"time"

	"github.com/claude-rc-launcher/elevate/internal/config"
)

// newApp builds the helper of a Windows node with the parts that reach the machine. "serve" runs the elevate service.
// "filter-path" keeps the folders of a PATH list that pass the path rule, for install.ps1.
func newApp() app {
	paths := config.Paths{
		Config: `C:\ProgramData\claude-rc-elevate\elevate.json`,
		Used:   `C:\ProgramData\claude-rc-elevate\used`,
	}
	files := win32FileSystem{}
	rule := aclPathRule{files: files}
	server := elevateServer{
		paths: paths,
		rule:  rule,
		audit: eventLogAudit{source: eventSource},
		newLauncher: func(path string) launcher {
			return jobObjectLauncher{files: files, path: path}
		},
		now: time.Now,
	}
	return app{
		paths:        paths,
		buildRequest: windowsRequests{files: files}.build,
		modes: map[string]mode{
			"serve":       server.mode,
			"filter-path": pathFilter{rule: rule}.mode,
		},
	}
}
