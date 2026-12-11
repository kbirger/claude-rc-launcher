package main

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/claude-rc-launcher/elevate/internal/request"
	"github.com/claude-rc-launcher/elevate/internal/ticket"
	"github.com/claude-rc-launcher/elevate/internal/ticket/tickettest"
)

const stepsFormat = "steps %v, want %v"

// approvalRecord is the list of the steps that the fake parts saw, in order.
type approvalRecord struct {
	steps []string
}

func (record *approvalRecord) add(step string) { record.steps = append(record.steps, step) }

type fakeUsed struct {
	record  *approvalRecord
	err     error
	claimed time.Time
	rand    string
}

func (used *fakeUsed) Claim(rand string, _ int64, now time.Time) error {
	used.record.add("claim")
	used.claimed, used.rand = now, rand
	return used.err
}

type fakeAudit struct {
	record *approvalRecord
	err    error
	lines  []string
}

func (audit *fakeAudit) write(line string) error {
	audit.record.add("audit")
	audit.lines = append(audit.lines, line)
	return audit.err
}

type fakeHost struct {
	record     *approvalRecord
	prepareErr error
	result     outcome
	runErr     error
	prepared   string
}

func (host *fakeHost) prepare(request request.Request) (string, error) {
	host.record.add("prepare")
	return "prepared " + request.Argv[0], host.prepareErr
}

func (host *fakeHost) run(prepared string) (outcome, error) {
	host.record.add("run")
	host.prepared = prepared
	return host.result, host.runErr
}

// approvalSetup is a core with fake parts and a valid version 1 ticket. Each clock read is one second after the last.
type approvalSetup struct {
	record *approvalRecord
	used   *fakeUsed
	audit  *fakeAudit
	host   *fakeHost
	core   approval[request.Request]
	token  string
	reads  []time.Time
}

func newApprovalSetup(t *testing.T) *approvalSetup {
	t.Helper()
	key := tickettest.NewKey(t)
	tokenCase := tickettest.NewCase(t, key)
	tokenCase.Request.Cwd = "/"
	record := &approvalRecord{}
	setup := &approvalSetup{
		record: record,
		used:   &fakeUsed{record: record},
		audit:  &fakeAudit{record: record},
		host:   &fakeHost{record: record, result: outcome{exit: 3}},
		token:  tokenCase.Token(t),
	}
	setup.core = approval[request.Request]{
		tickets: ticket.V1Tickets(tickettest.Config(t, key)),
		used:    setup.used,
		audit:   setup.audit,
		now: func() time.Time {
			read := tickettest.Now.Add(time.Duration(len(setup.reads)) * time.Second)
			setup.reads = append(setup.reads, read)
			return read
		},
	}
	return setup
}

func (setup *approvalSetup) run() (outcome, error) {
	return runApproved[request.Request, string](setup.core, setup.host, setup.token, tickettest.Caller)
}

func TestApprovalRunsTheStepsInOrder(t *testing.T) {
	setup := newApprovalSetup(t)
	got, err := setup.run()
	if err != nil {
		t.Fatal(err)
	}
	if got.exit != 3 || setup.host.prepared != "prepared /bin/sh" {
		t.Fatalf("outcome %+v, prepared %q", got, setup.host.prepared)
	}
	if want := []string{"prepare", "claim", "audit", "run"}; !slices.Equal(setup.record.steps, want) {
		t.Fatalf(stepsFormat, setup.record.steps, want)
	}
	if len(setup.audit.lines) != 1 || !strings.HasPrefix(setup.audit.lines[0], "approved by alice: user=bob runas=root") {
		t.Fatalf("audit lines %q", setup.audit.lines)
	}
}

func TestApprovalRefusesABadTicketBeforeAnyStep(t *testing.T) {
	setup := newApprovalSetup(t)
	setup.token = "not.a.token"
	if _, err := setup.run(); err == nil || !strings.HasPrefix(err.Error(), "ticket: ") {
		t.Fatalf("want a ticket error, got %v", err)
	}
	if len(setup.record.steps) != 0 {
		t.Fatalf("steps after a refused ticket: %v", setup.record.steps)
	}
}

func TestApprovalPrepareErrorClaimsNothing(t *testing.T) {
	setup := newApprovalSetup(t)
	setup.host.prepareErr = errors.New("run-as user: unknown")
	if _, err := setup.run(); err == nil || err.Error() != "run-as user: unknown" {
		t.Fatalf("want the prepare error, got %v", err)
	}
	if want := []string{"prepare"}; !slices.Equal(setup.record.steps, want) {
		t.Fatalf(stepsFormat, setup.record.steps, want)
	}
}

func TestApprovalClaimErrorWritesNoAudit(t *testing.T) {
	setup := newApprovalSetup(t)
	setup.used.err = errors.New("ticket: already used")
	if _, err := setup.run(); err == nil || err.Error() != "ticket: already used" {
		t.Fatalf("want the claim error, got %v", err)
	}
	if want := []string{"prepare", "claim"}; !slices.Equal(setup.record.steps, want) {
		t.Fatalf(stepsFormat, setup.record.steps, want)
	}
}

func TestApprovalAuditErrorRunsNothing(t *testing.T) {
	setup := newApprovalSetup(t)
	setup.audit.err = errors.New("cannot write the audit record: no log")
	if _, err := setup.run(); err == nil || err.Error() != "cannot write the audit record: no log" {
		t.Fatalf("want the audit error, got %v", err)
	}
	if want := []string{"prepare", "claim", "audit"}; !slices.Equal(setup.record.steps, want) {
		t.Fatalf(stepsFormat, setup.record.steps, want)
	}
}

func TestApprovalClaimReadsTheClockAgain(t *testing.T) {
	setup := newApprovalSetup(t)
	if _, err := setup.run(); err != nil {
		t.Fatal(err)
	}
	if len(setup.reads) != 2 {
		t.Fatalf("clock reads %v, want two", setup.reads)
	}
	if !setup.used.claimed.Equal(setup.reads[1]) {
		t.Fatalf("claim at %v, want the second read %v", setup.used.claimed, setup.reads[1])
	}
}

func TestApprovalPassesAKilledOutcome(t *testing.T) {
	setup := newApprovalSetup(t)
	setup.host.result = outcome{killed: true}
	got, err := setup.run()
	if err != nil || !got.killed {
		t.Fatalf("want killed, got %+v, %v", got, err)
	}
}

func TestApprovalRunErrorReachesTheCaller(t *testing.T) {
	setup := newApprovalSetup(t)
	setup.host.runErr = errors.New("cannot run /bin/sh")
	if _, err := setup.run(); err == nil || err.Error() != "cannot run /bin/sh" {
		t.Fatalf("want the run error, got %v", err)
	}
}
