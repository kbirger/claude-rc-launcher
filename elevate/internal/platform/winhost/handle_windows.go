package winhost

import "golang.org/x/sys/windows"

// closeHandle closes a handle that the helper no longer needs. A failed close leaves nothing to do: the handle is
// either closed or ends with the process.
func closeHandle(handle windows.Handle) {
	_ = windows.CloseHandle(handle)
}
