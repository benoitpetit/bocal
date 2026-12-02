// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Bocal contributors

//go:build linux

package server

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"bocal/guest/agent/internal/gsp"
)

const (
	defaultNetSocketPath = "/tmp/bocal-net.sock"
	netBridgeTimeout     = 35 * time.Second
)

type netClientRequest struct {
	Method    string `json:"method"`
	URL       string `json:"url"`
	TimeoutMS int64  `json:"timeout_ms"`
}

type netClientReply struct {
	OK        bool   `json:"ok"`
	Status    int    `json:"status,omitempty"`
	ContentType string `json:"content_type,omitempty"`
	BodyB64   string `json:"body_b64,omitempty"`
	Code      string `json:"code,omitempty"`
	Message   string `json:"message,omitempty"`
	Retryable bool   `json:"retryable,omitempty"`
}

type netBridge struct {
	server  *Server
	mu      sync.Mutex
	pending map[string]chan gsp.NetResponse
	closed  bool
}

func newNetBridge(server *Server) *netBridge {
	return &netBridge{server: server, pending: make(map[string]chan gsp.NetResponse)}
}

func (s *Server) startNetBridge(path string) (*netBridge, error) {
	if path == "" {
		path = defaultNetSocketPath
	}
	if len(path) > 107 || !strings.HasPrefix(path, "/") {
		return nil, errors.New("invalid guest network socket path")
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o666); err != nil {
		_ = listener.Close()
		return nil, err
	}
	s.netListener = listener
	bridge := newNetBridge(s)
	go bridge.accept(listener)
	return bridge, nil
}

func (b *netBridge) accept(listener net.Listener) {
	for {
		connection, err := listener.Accept()
		if err != nil {
			return
		}
		go b.handle(connection)
	}
}

func (b *netBridge) handle(connection net.Conn) {
	defer connection.Close()
	var request netClientRequest
	if err := json.NewDecoder(connection).Decode(&request); err != nil {
		return
	}
	reply := b.request(request)
	_ = json.NewEncoder(connection).Encode(reply)
}

func (b *netBridge) request(request netClientRequest) netClientReply {
	method := request.Method
	if method == "" {
		method = "GET"
	}
	timeoutMS := request.TimeoutMS
	if timeoutMS == 0 {
		timeoutMS = 10_000
	}
	if (method != "GET" && method != "HEAD") || len(request.URL) == 0 || len(request.URL) > 2_048 ||
		!strings.HasPrefix(request.URL, "https://") || timeoutMS < 1 || timeoutMS > 30_000 {
		return netClientReply{Code: "INVALID_ARGUMENT", Message: "invalid guest network request"}
	}
	id, err := newRequestID()
	if err != nil {
		return netClientReply{Code: "INTERNAL", Message: "could not create request id"}
	}
	waiter := make(chan gsp.NetResponse, 1)
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return netClientReply{Code: "NOT_READY", Message: "guest network bridge is closed"}
	}
	if len(b.pending) != 0 {
		b.mu.Unlock()
		return netClientReply{Code: "BUSY", Message: "another guest network request is active"}
	}
	b.pending[id] = waiter
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		delete(b.pending, id)
		b.mu.Unlock()
	}()

	err = b.server.send(event{
		V:   b.server.protocolNumber(),
		Type: "event",
		ID:  id,
		Op:  string(gsp.OpNetRequest),
		Payload: gsp.NetRequestEventPayload{
			URL:       request.URL,
			Method:    method,
			TimeoutMS: timeoutMS,
		},
	})
	if err != nil {
		return netClientReply{Code: "RUNTIME_UNAVAILABLE", Message: "could not send network request"}
	}

	timer := time.NewTimer(netBridgeTimeout)
	defer timer.Stop()
	select {
	case response := <-waiter:
		if !response.OK {
			reply := netClientReply{Code: "UNSUPPORTED_CAPABILITY", Message: "host refused the request"}
			if response.Error != nil {
				reply.Code = response.Error.Code
				reply.Message = response.Error.Message
				reply.Retryable = response.Error.Retryable
			}
			return reply
		}
		return netClientReply{
			OK:          true,
			Status:      response.Payload.Status,
			ContentType: response.Payload.ContentType,
			BodyB64:     response.Payload.BodyB64,
		}
	case <-timer.C:
		return netClientReply{Code: "TIMEOUT", Message: "guest network request timed out"}
	}
}

func (b *netBridge) resolve(response gsp.NetResponse) {
	b.mu.Lock()
	waiter := b.pending[response.ID]
	b.mu.Unlock()
	if waiter != nil {
		waiter <- response
	}
}

func (b *netBridge) close() {
	b.mu.Lock()
	b.closed = true
	for _, waiter := range b.pending {
		waiter <- gsp.NetResponse{ID: "", OK: false, Error: &gsp.ResponseError{
			Code: "RUNTIME_UNAVAILABLE", Message: "guest network bridge is closing",
		}}
	}
	b.mu.Unlock()
}

func newRequestID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	raw[6] = (raw[6] & 0x0f) | 0x40
	raw[8] = (raw[8] & 0x3f) | 0x80
	hexID := hex.EncodeToString(raw[:])
	return fmt.Sprintf("%s-%s-%s-%s-%s", hexID[0:8], hexID[8:12], hexID[12:16], hexID[16:20], hexID[20:32]), nil
}
