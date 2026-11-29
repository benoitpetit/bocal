//go:build linux

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"syscall"
	"time"

	"bocal/guest/agent/internal/jobs"
	"bocal/guest/agent/internal/server"
	"bocal/guest/agent/internal/workspace"
)

var (
	imageID     = ""
	imageDigest = ""
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "bocal-guestd: %v\n", err)
		os.Exit(1)
	}
}

func run() error {
	if imageID != expectedImageID() || !validDigest(imageDigest) {
		return errors.New("guest daemon build identity is missing or unsupported")
	}
	if err := enableChildSubreaper(); err != nil {
		return fmt.Errorf("enable child reaping: %w", err)
	}
	workspaceRoot, err := workspace.NewRoot("/workspace", 1000, 1000)
	if err != nil {
		return fmt.Errorf("open private workspace controls: %w", err)
	}
	defer workspaceRoot.Close()

	jobManager, err := jobs.NewManager(workspaceRoot, "/sys/fs/cgroup/bocal/jobs")
	if err != nil {
		return fmt.Errorf("open required job cgroup controls: %w", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if closeErr := jobManager.Close(ctx); closeErr != nil {
			fmt.Fprintf(os.Stderr, "bocal-guestd cleanup: %v\n", closeErr)
		}
	}()

	connection, err := openControlStream(context.Background())
	if err != nil {
		return err
	}
	defer connection.Close()

	fmt.Fprintln(os.Stdout, "BOCAL_GUESTD_READY=1")
	return server.Serve(connection, server.Config{
		ProtocolVersion: guestProtocolVersion(),
		RuntimeID:       guestRuntimeID(),
		GuestArch:       guestArchitecture(),
		ImageID:         imageID,
		ImageDigest:     imageDigest,
		Workspace:       workspaceRoot,
		Jobs:            jobManager,
		Shutdown:        shutdownGuest,
	})
}

func enableChildSubreaper() error {
	const prSetChildSubreaper = 36
	_, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, prSetChildSubreaper, 1, 0)
	if errno != 0 {
		return errno
	}
	return nil
}

func validDigest(value string) bool {
	if len(value) != 64 {
		return false
	}
	for _, character := range value {
		if !(character >= '0' && character <= '9') && !(character >= 'a' && character <= 'f') {
			return false
		}
	}
	return true
}
