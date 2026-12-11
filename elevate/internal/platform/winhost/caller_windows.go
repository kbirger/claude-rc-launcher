package winhost

import (
	"errors"
	"fmt"

	"github.com/claude-rc-launcher/elevate/internal/config"
	"golang.org/x/sys/windows"
)

// callerFromPipe names the client of a connected pipe. Windows gives the process id of the client, and the account
// of that process's token must be one of the session accounts. The message of the client names nothing here.
func callerFromPipe(pipe windows.Handle, accounts []config.Account) (config.Caller, error) {
	process, err := openPipeClient(pipe, windows.PROCESS_QUERY_LIMITED_INFORMATION)
	if err != nil {
		return config.Caller{}, err
	}
	defer closeHandle(process)
	return callerFromProcess(process, accounts)
}

// openPipeClient opens the process at the other end of the pipe with access. The run step opens it once and uses
// that one handle for the account and for the copy of the output handles.
func openPipeClient(pipe windows.Handle, access uint32) (windows.Handle, error) {
	var pid uint32
	if err := windows.GetNamedPipeClientProcessId(pipe, &pid); err != nil {
		return 0, fmt.Errorf("caller: cannot read the client process: %w", err)
	}
	process, err := windows.OpenProcess(access, false, pid)
	if err != nil {
		return 0, fmt.Errorf("caller: cannot open the client process: %w", err)
	}
	return process, nil
}

// callerFromProcess names the session account of a process. The user SID of its token must be one of accounts.
func callerFromProcess(process windows.Handle, accounts []config.Account) (config.Caller, error) {
	sid, err := processSid(process)
	if err != nil {
		return config.Caller{}, err
	}
	for _, account := range accounts {
		listed, err := windows.StringToSid(account.SID)
		if err == nil && listed.Equals(sid) {
			return config.Caller{User: account.Name, SID: account.SID}, nil
		}
	}
	return config.Caller{}, errors.New("caller: account is not a session account")
}

// processSid is the user SID of the token of a process.
func processSid(process windows.Handle) (*windows.SID, error) {
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); err != nil {
		return nil, fmt.Errorf("caller: cannot open the client token: %w", err)
	}
	defer func() { _ = token.Close() }() // read only: a close error loses nothing
	user, err := token.GetTokenUser()
	if err != nil {
		return nil, fmt.Errorf("caller: cannot read the client account: %w", err)
	}
	// The token user lives in the buffer of GetTokenUser; copy it so that it outlives that buffer.
	return user.User.Sid.Copy()
}
