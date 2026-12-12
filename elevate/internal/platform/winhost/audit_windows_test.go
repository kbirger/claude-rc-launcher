package winhost

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/claude-rc-launcher/elevate/internal/wintest"
	"golang.org/x/sys/windows/svc/eventlog"
)

func TestAuditEventRefusesAnUnregisteredSource(t *testing.T) {
	source := fmt.Sprintf("claude-rc-elevate-test-none-%d", os.Getpid())
	err := auditEventFrom(source, "approved by kir: test")
	if err == nil || !strings.Contains(err.Error(), "audit: the event source "+source+" is not registered") {
		t.Fatalf(errIs, err)
	}
}

// The run step shows this text to the client when the record cannot be written.
func TestEventLogAuditNamesTheRecord(t *testing.T) {
	source := fmt.Sprintf("claude-rc-elevate-test-none-%d", os.Getpid())
	err := EventLogAudit{Source: source}.Write("approved by kir: test")
	if err == nil || !strings.HasPrefix(err.Error(), "cannot write the audit record: audit: the event source ") {
		t.Fatalf(errIs, err)
	}
}

func TestAuditEventWritesToTheApplicationLog(t *testing.T) {
	source := fmt.Sprintf("claude-rc-elevate-test-%d", os.Getpid())
	if err := eventlog.InstallAsEventCreate(source, eventlog.Info); err != nil {
		wintest.SkipOutsideCI(t, "cannot register the event source: %v", err)
	}
	t.Cleanup(func() { _ = eventlog.Remove(source) })

	line := fmt.Sprintf(`approved by kir: user="HOST\\kir" runas=SYSTEM rand=r%d`, os.Getpid())
	if err := auditEventFrom(source, line); err != nil {
		t.Fatalf("auditEventFrom: %v", err)
	}
	query := fmt.Sprintf("*[System[Provider[@Name='%s']]]", source)
	out, err := exec.Command("wevtutil.exe", "qe", "Application", "/q:"+query, "/c:1", "/rd:true", "/f:text").CombinedOutput()
	if err != nil {
		t.Fatalf("wevtutil: %v: %s", err, out)
	}
	if !strings.Contains(string(out), line) {
		t.Fatalf("the Application log does not hold the line:\n%s", out)
	}
}
