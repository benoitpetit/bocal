//go:build linux

package server

import (
	"encoding/base64"
	"net"
	"testing"
	"time"

	"bocal/guest/agent/internal/gsp"
)

func TestPortRelayForwardsGuestBytesAndHostWrites(t *testing.T) {
	upstream, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer upstream.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		conn, err := upstream.Accept()
		if err == nil {
			accepted <- conn
		}
	}()

	root := newServerTestWorkspace(t)
	client, guest := net.Pipe()
	cfg := testServerConfig(root, &fakeJobManager{})
	cfg.NetSocketPath = "/tmp/bocal-relay-1.sock"
	done := make(chan error, 1)
	go func() {
		done <- Serve(guest, cfg)
	}()
	time.Sleep(20 * time.Millisecond)
	select {
	case err := <-done:
		t.Fatalf("Serve exited early: %v", err)
	default:
	}

	requestID := "11111111-1111-4111-8111-111111111111"
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: requestID, Op: gsp.OpPortPublish,
		Payload: gsp.PortPublishPayload{GuestPort: uint32(upstream.Addr().(*net.TCPAddr).Port)},
	})
	response := readTestMessage(t, client)
	if response["ok"] != true {
		t.Fatalf("publish refused: %v", response)
	}
	payload, ok := response["payload"].(map[string]any)
	if !ok || payload["relay_id"] == nil {
		t.Fatalf("missing relay id: %v", response)
	}
	relayID := payload["relay_id"].(string)

	conn := <-accepted
	defer conn.Close()
	if _, err := conn.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	event := readTestMessage(t, client)
	if event["op"] != string(gsp.OpPortData) {
		t.Fatalf("expected port.data, got %v", event["op"])
	}
	eventPayload := event["payload"].(map[string]any)
	if eventPayload["relay_id"] != relayID {
		t.Fatalf("wrong relay id: %v", eventPayload)
	}
	data, err := base64.StdEncoding.DecodeString(eventPayload["data_b64"].(string))
	if err != nil || string(data) != "hello" {
		t.Fatalf("wrong guest bytes: %q %v", data, err)
	}

	writeID := "22222222-2222-4222-8222-222222222222"
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: writeID, Op: gsp.OpPortWrite,
		Payload: gsp.PortDataPayload{
			RelayID: relayID, Seq: 1,
			DataB64: base64.StdEncoding.EncodeToString([]byte("world")),
		},
	})
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 5)
	if _, err := conn.Read(buf); err != nil || string(buf) != "world" {
		t.Fatalf("host write did not reach TCP: %q %v", buf, err)
	}

	_ = client.Close()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Serve did not stop on control stream close")
	}
}

func TestPortRelayRefusesPrivilegedGuestPort(t *testing.T) {
	root := newServerTestWorkspace(t)
	client, guest := net.Pipe()
	cfg := testServerConfig(root, &fakeJobManager{})
	cfg.NetSocketPath = "/tmp/bocal-relay-2.sock"
	go func() { _ = Serve(guest, cfg) }()

	id := "44444444-4444-4444-8444-444444444444"
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: id, Op: gsp.OpPortPublish,
		Payload: gsp.PortPublishPayload{GuestPort: 80},
	})
	response := readTestMessage(t, client)
	if response["ok"] != false {
		t.Fatalf("privileged port should be refused: %v", response)
	}
}