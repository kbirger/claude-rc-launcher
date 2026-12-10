package main

import (
	"errors"
	"fmt"

	"golang.org/x/sys/windows"
)

// callerFromPipe names the client of a connected pipe. Windows gives the process id of the client, and the account
// of that process's token must be one of the session accounts. The message of the client names nothing here.
func callerFromPipe(pipe windows.Handle, accounts []Account) (Caller, error) {
	sid, err := pipeClientSid(pipe)
	if err != nil {
		return Caller{}, err
	}
	for _, account := range accounts {
		listed, err := windows.StringToSid(account.SID)
		if err == nil && listed.Equals(sid) {
			return Caller{User: account.Name, SID: account.SID}, nil
		}
	}
	return Caller{}, errors.New("caller: account is not a session account")
}

// pipeClientSid is the user SID of the token of the process at the other end of the pipe.
func pipeClientSid(pipe windows.Handle) (*windows.SID, error) {
	var pid uint32
	if err := windows.GetNamedPipeClientProcessId(pipe, &pid); err != nil {
		return nil, fmt.Errorf("caller: cannot read the client process: %w", err)
	}
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return nil, fmt.Errorf("caller: cannot open the client process: %w", err)
	}
	defer windows.CloseHandle(process)
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); err != nil {
		return nil, fmt.Errorf("caller: cannot open the client token: %w", err)
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return nil, fmt.Errorf("caller: cannot read the client account: %w", err)
	}
	// The token user lives in the buffer of GetTokenUser; copy it so that it outlives that buffer.
	return user.User.Sid.Copy()
}
