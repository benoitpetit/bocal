//go:build linux && arm64

package main

import (
	"context"
	"net"

	"bocal/guest/agent/internal/transport"
	"golang.org/x/sys/unix"
)

func expectedImageID() string      { return "bocal-unkernel-aarch64-v1" }
func guestProtocolVersion() string { return "GSP/0.2" }
func guestRuntimeID() string       { return "unkernel" }
func guestArchitecture() string    { return "aarch64" }

func openControlStream(ctx context.Context) (net.Conn, error) {
	return transport.DialHost(ctx)
}

func shutdownGuest() error {
	return unix.Reboot(unix.LINUX_REBOOT_CMD_POWER_OFF)
}
