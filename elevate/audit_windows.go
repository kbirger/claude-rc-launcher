package main

import (
	"fmt"

	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc/eventlog"
)

// eventSource is the source of the audit records in the Application log. The installer registers it.
const eventSource = "claude-rc-elevate"

// auditEventID is the id of an audit record. The installer registers the source with EventCreate.exe as its message
// file, and that file has a message for the ids 1 to 1000 that shows the string as it is.
const auditEventID = 1

// eventLogAudit writes the audit record of an approved request to the Application log, under source. Without the
// record, the command does not run.
type eventLogAudit struct {
	source string
}

func (audit eventLogAudit) write(line string) error {
	if err := auditEventFrom(audit.source, line); err != nil {
		return fmt.Errorf("cannot write the audit record: %w", err)
	}
	return nil
}

// auditEventFrom writes line as an information record of source. It refuses a source that is not registered:
// Windows would still take the record, but under a source that anyone can name.
func auditEventFrom(source, line string) error {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE,
		`SYSTEM\CurrentControlSet\Services\EventLog\Application\`+source, registry.QUERY_VALUE)
	if err != nil {
		return fmt.Errorf("audit: the event source %s is not registered: %w", source, err)
	}
	_ = key.Close() // only the existence of the key was asked
	log, err := eventlog.Open(source)
	if err != nil {
		return fmt.Errorf("audit: %w", err)
	}
	if err := log.Info(auditEventID, line); err != nil {
		_ = log.Close() // the write error is the one to report
		return fmt.Errorf("audit: %w", err)
	}
	return log.Close()
}
