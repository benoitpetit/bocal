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
func TestPortCloseDisconnectsGuestRelayAndKeepsControlStream(t *testing.T) {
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
	cfg.NetSocketPath = "/tmp/bocal-relay-3.sock"
	done := make(chan error, 1)
	go func() { done <- Serve(guest, cfg) }()
	time.Sleep(20 * time.Millisecond)
	select {
	case err := <-done:
		t.Fatalf("Serve exited early: %v", err)
	default:
	}

	publishID := "55555555-5555-4555-8555-555555555555"
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: publishID, Op: gsp.OpPortPublish,
		Payload: gsp.PortPublishPayload{GuestPort: uint32(upstream.Addr().(*net.TCPAddr).Port)},
	})
	response := readTestMessage(t, client)
	if response["ok"] != true {
		t.Fatalf("publish refused: %v", response)
	}
	relayID := response["payload"].(map[string]any)["relay_id"].(string)
	conn := <-accepted
	defer conn.Close()

	closeID := "66666666-6666-4666-8666-666666666666"
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: closeID, Op: gsp.OpPortClose,
		Payload: gsp.PortClosePayload{RelayID: relayID},
	})
	if response := readTestMessage(t, client); response["ok"] != true {
		t.Fatalf("port.close refused: %v", response)
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 1)
	if n, err := conn.Read(buf); n != 0 || err == nil {
		t.Fatalf("guest TCP connection survived port.close: n=%d err=%v", n, err)
	}

	// A stale write and a new publish both reply instead of killing the stream.
	writeID := "77777777-7777-4777-8777-777777777777"
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: writeID, Op: gsp.OpPortWrite,
		Payload: gsp.PortDataPayload{
			RelayID: relayID, Seq: 9,
			DataB64: base64.StdEncoding.EncodeToString([]byte("stale")),
		},
	})
	if response := readTestMessage(t, client); response["ok"] != false {
		t.Fatalf("stale write should be a GSP error, got %v", response)
	}
	secondID := "88888888-8888-4888-8888-888888888888"
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: secondID, Op: gsp.OpPortPublish,
		Payload: gsp.PortPublishPayload{GuestPort: uint32(upstream.Addr().(*net.TCPAddr).Port)},
	})
	if response := readTestMessage(t, client); response["ok"] != true {
		t.Fatalf("control stream died after port.close: %v", response)
	}

	_ = client.Close()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Serve did not stop")
	}
}