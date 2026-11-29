//go:build linux

package transport

import (
	"context"
	"errors"
	"net"
	"time"

	"github.com/mdlayher/vsock"
)

const (
	HostVSockPort       = uint32(5000)
	vsockAttemptTimeout = 2 * time.Second
	initialRetryDelay   = 100 * time.Millisecond
	maximumRetryDelay   = time.Second
)

// DialHost connects the guest daemon to Unkernel's host listener. Each dial is
// bounded and transient boot-order failures are retried with capped backoff.
func DialHost(ctx context.Context) (net.Conn, error) {
	if ctx == nil {
		return nil, errors.New("vsock dial requires a context")
	}
	return dialWithRetry(ctx, func(parent context.Context) (net.Conn, error) {
		attempt, cancel := context.WithTimeout(parent, vsockAttemptTimeout)
		defer cancel()
		connection, err := vsock.DialContext(attempt, vsock.Host, HostVSockPort, nil)
		if err != nil {
			return nil, err
		}
		return connection, nil
	}, initialRetryDelay)
}

func dialWithRetry(
	ctx context.Context,
	dial func(context.Context) (net.Conn, error),
	firstDelay time.Duration,
) (net.Conn, error) {
	if ctx == nil || dial == nil || firstDelay <= 0 {
		return nil, errors.New("invalid vsock retry configuration")
	}
	delay := firstDelay
	var lastErr error
	for {
		if err := ctx.Err(); err != nil {
			return nil, errors.Join(lastErr, err)
		}
		connection, err := dial(ctx)
		if err == nil {
			if connection == nil {
				return nil, errors.New("vsock dial returned an empty connection")
			}
			if ctx.Err() != nil {
				_ = connection.Close()
				return nil, errors.Join(ctx.Err(), lastErr)
			}
			return connection, nil
		}
		lastErr = err

		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return nil, errors.Join(lastErr, ctx.Err())
		}
		if delay < maximumRetryDelay {
			delay *= 2
			if delay > maximumRetryDelay {
				delay = maximumRetryDelay
			}
		}
	}
}
