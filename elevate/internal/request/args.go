package request

// Args are the options of request mode, which the request builder of each platform reads. Runas is empty when
// --runas was not given.
type Args struct {
	Runas   string
	Expires int
	Argv    []string
}
