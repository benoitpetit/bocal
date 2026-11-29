//go:build linux

package transport

import (
	"context"
	"errors"
	"net"
	"testing"
	"time"
)

func TestDialWithRetryRetriesAndReturnsConnection(t *testing.T) {
	client, peer := net.Pipe()
	defer peer.Close()
	attempts := 0
	connection, err := dialWithRetry(context.Background(), func(context.Context) (net.Conn, error) {
		attempts++
		if attempts == 1 {
			return nil, errors.New("vsock not ready")
		}
		return client, nil
	}, time.Millisecond)
	if err != nil || connection != client || attempts != 2 {
		t.Fatalf("dialWithRetry() = (%v, %v), attempts=%d; want the second connection", connection, err, attempts)
	}
	_ = connection.Close()
}

func TestDialWithRetryHonorsContextDeadline(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	attempts := 0
	_, err := dialWithRetry(ctx, func(context.Context) (net.Conn, error) {
		attempts++
		return nil, errors.New("vsock unavailable")
	}, time.Millisecond)
	if !errors.Is(err, context.DeadlineExceeded) || attempts < 1 {
		t.Fatalf("dialWithRetry() error=%v attempts=%d; want deadline exceeded after attempts", err, attempts)
	}
}
