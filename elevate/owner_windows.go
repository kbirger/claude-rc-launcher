package main

import (
	"errors"
	"os"
)

// checkConfigOwner refuses every config file until the Windows owner check exists. The mode bits of a Windows file
// say nothing about who can write it, so the Linux check does not apply.
func checkConfigOwner(os.FileInfo) error {
	return errors.New("config: the owner check is not built on Windows yet")
}
