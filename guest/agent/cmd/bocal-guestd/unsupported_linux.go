//go:build linux && !arm64

package main

import (
	"context"
	"errors"
	"io"
)

func expectedImageID() string      { return "" }
func guestProtocolVersion() string { return "" }
func guestRuntimeID() string       { return "" }
func guestArchitecture() string    { return "" }

func openControlStream(context.Context) (io.ReadWriteCloser, error) {
	return nil, errors.New("guest daemon supports only Linux AArch64")
}

func shutdownGuest() error {
	return errors.New("guest daemon supports only Linux AArch64")
}
