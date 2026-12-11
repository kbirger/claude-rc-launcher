package main

const (
	configPath = `C:\ProgramData\claude-rc-elevate\elevate.json`
	usedDir    = `C:\ProgramData\claude-rc-elevate\used`
)

// newApp builds the helper of a Windows node. "serve" runs the elevate service. "filter-path" keeps the folders of a
// PATH list that pass the path rule, for install.ps1.
func newApp() app {
	return app{
		paths: platformPaths{config: configPath, used: usedDir},
		modes: map[string]mode{
			"serve":       serveMode,
			"filter-path": filterPathMode,
		},
	}
}
