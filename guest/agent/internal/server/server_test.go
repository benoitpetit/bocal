//go:build linux

package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"bocal/guest/agent/internal/gsp"
	"bocal/guest/agent/internal/jobs"
	"bocal/guest/agent/internal/workspace"
)

const testImageDigest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func testServerConfig(root *workspace.Root, manager JobManager) Config {
	return Config{
		ProtocolVersion: gsp.ProtocolV02, RuntimeID: "unkernel", GuestArch: "aarch64",
		ImageID: "bocal-unkernel-aarch64-v1", ImageDigest: testImageDigest,
		Workspace: root, Jobs: manager, Shutdown: func() error { return nil },
	}
}

func TestServerHandlesV02IdentityAndFragmentedControlStreamReads(t *testing.T) {
	root := newServerTestWorkspace(t)
	client, guest := net.Pipe()
	serverDone := make(chan error, 1)
	go func() {
		serverDone <- Serve(guest, Config{
			ProtocolVersion: "GSP/0.2", RuntimeID: "unkernel", GuestArch: "aarch64",
			ImageID: "bocal-unkernel-aarch64-v1", ImageDigest: testImageDigest,
			Workspace: root, Jobs: &fakeJobManager{},
			Shutdown: func() error { return nil },
		})
	}()

	challenge := "a73c999e-6261-43ce-a834-f36fb3935dfd"
	sendTestRequest(t, fragmentedWriter{Writer: client, writeLimit: 1}, gsp.Request{
		V: 2, Type: "request", ID: "4ca62f59-6f09-4919-9c51-299068a2b314", Op: gsp.OpHello,
		Payload: gsp.HelloPayload{
			HostChallenge: challenge, GuestProtocol: "GSP/0.2",
			ImageID: "bocal-unkernel-aarch64-v1", ImageDigest: testImageDigest,
		},
	})
	response := readTestMessage(t, client)
	if response["v"] != float64(2) || response["ok"] != true {
		t.Fatalf("GSP/0.2 hello response = %#v", response)
	}
	payload := response["payload"].(map[string]any)
	if payload["guest_protocol"] != "GSP/0.2" || payload["host_challenge"] != challenge ||
		payload["runtime"] != "unkernel" || payload["guest_arch"] != "aarch64" ||
		payload["image_id"] != "bocal-unkernel-aarch64-v1" || payload["image_digest"] != testImageDigest {
		t.Fatalf("GSP/0.2 hello identity = %#v", payload)
	}

	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: "0735e6b5-3b6b-49d8-883b-a562bfbc5f67", Op: gsp.OpPing,
		Payload: gsp.EmptyPayload{},
	})
	if ping := readTestMessage(t, client); ping["v"] != float64(2) || ping["ok"] != true {
		t.Fatalf("GSP/0.2 ping response = %#v", ping)
	}

	_ = client.Close()
	if err := <-serverDone; err != nil {
		t.Fatalf("Serve() after clean close = %v", err)
	}
}

func TestServerStopsJobsBeforeAcknowledgingV02Shutdown(t *testing.T) {
	root := newServerTestWorkspace(t)
	manager := &fakeJobManager{busy: true}
	shutdownCalled := false
	client, guest := net.Pipe()
	serverDone := make(chan error, 1)
	go func() {
		serverDone <- Serve(guest, Config{
			ProtocolVersion: "GSP/0.2", RuntimeID: "unkernel", GuestArch: "aarch64",
			ImageID: "bocal-unkernel-aarch64-v1", ImageDigest: testImageDigest,
			Workspace: root, Jobs: manager,
			Shutdown: func() error {
				shutdownCalled = true
				if !manager.closed || manager.Busy() {
					return errors.New("guest jobs were not stopped before shutdown callback")
				}
				return nil
			},
		})
	}()
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: "4ca62f59-6f09-4919-9c51-299068a2b314",
		Op: gsp.Operation("runtime.shutdown"), Payload: gsp.EmptyPayload{},
	})
	response := readTestMessage(t, client)
	if response["v"] != float64(2) || response["ok"] != true ||
		response["payload"].(map[string]any)["shutdown_started"] != true {
		t.Fatalf("shutdown response = %#v", response)
	}
	_ = client.Close()
	if err := <-serverDone; err != nil {
		t.Fatalf("Serve() after shutdown = %v", err)
	}
	if !manager.closed || !shutdownCalled {
		t.Fatalf("shutdown order: jobs closed=%v poweroff callback=%v", manager.closed, shutdownCalled)
	}
}

func TestServerRejectsGSPV01ControlStream(t *testing.T) {
	root := newServerTestWorkspace(t)
	client, guest := net.Pipe()
	serverDone := make(chan error, 1)
	go func() {
		serverDone <- Serve(guest, testServerConfig(root, &fakeJobManager{}))
	}()
	sendTestRequest(t, client, gsp.Request{
		V: 1, Type: "request", ID: "4ca62f59-6f09-4919-9c51-299068a2b314",
		Op: gsp.OpPing, Payload: gsp.EmptyPayload{},
	})
	if err := <-serverDone; !errors.Is(err, gsp.ErrInvalidMessage) {
		t.Fatalf("Serve(GSP/0.1 request) error = %v; want %v", err, gsp.ErrInvalidMessage)
	}
	_ = client.Close()
}

type fragmentedWriter struct {
	io.Writer
	writeLimit int
}

func (writer fragmentedWriter) Write(data []byte) (int, error) {
	if len(data) > writer.writeLimit {
		data = data[:writer.writeLimit]
	}
	return writer.Writer.Write(data)
}

func TestServerKeepsPingResponsiveDuringAnExecRequest(t *testing.T) {
	root := newServerTestWorkspace(t)
	events := make(chan jobs.ChunkEvent, 1)
	result := make(chan jobs.JobResult, 1)
	manager := &fakeJobManager{handle: &jobs.Handle{Events: events, Result: result}}
	client, guest := net.Pipe()
	serverDone := make(chan error, 1)
	go func() {
		serverDone <- Serve(guest, testServerConfig(root, manager))
	}()

	jobID := "c5b58e90-4c93-4a86-aac2-3639a20143d2"
	requestID := "a9c0bf76-7f14-49cb-83cc-91acd3d22ad0"
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: requestID, Op: gsp.OpExecStart,
		Payload: gsp.ExecStartPayload{
			JobID: jobID, Command: "sleep 1", CWD: "/workspace", Env: map[string]string{},
			TimeoutMS: 1000, MaxOutputBytes: 1024,
		},
	})
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: "4ca62f59-6f09-4919-9c51-299068a2b314", Op: gsp.OpPing,
		Payload: gsp.EmptyPayload{},
	})
	ping := readTestMessage(t, client)
	if ping["type"] != "response" || ping["id"] != "4ca62f59-6f09-4919-9c51-299068a2b314" {
		t.Fatalf("ping was not answered while exec was active: %#v", ping)
	}

	var exitCode = 0
	events <- jobs.ChunkEvent{JobID: jobID, Stream: "stdout", Seq: 0, Data: []byte("hi")}
	close(events)
	result <- jobs.JobResult{JobID: jobID, ExitCode: &exitCode, Termination: jobs.TerminationNormal}

	chunk := readTestMessage(t, client)
	if chunk["type"] != "event" || chunk["id"] != requestID || chunk["op"] != "exec.chunk" {
		t.Fatalf("exec chunk = %#v", chunk)
	}
	terminal := readTestMessage(t, client)
	if terminal["type"] != "response" || terminal["id"] != requestID || terminal["ok"] != true {
		t.Fatalf("exec terminal = %#v", terminal)
	}
	if manager.started != 1 {
		t.Fatalf("Manager.Start calls = %d; want 1", manager.started)
	}

	_ = client.Close()
	if err := <-serverDone; err != nil {
		t.Fatalf("Serve() after clean close = %v", err)
	}
}

func TestServerCancelAckReportsWhetherTheStopIntentWon(t *testing.T) {
	root := newServerTestWorkspace(t)
	client, guest := net.Pipe()
	manager := &fakeJobManager{cancelRequested: false}
	serverDone := make(chan error, 1)
	go func() {
		serverDone <- Serve(guest, testServerConfig(root, manager))
	}()
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: "4ca62f59-6f09-4919-9c51-299068a2b314", Op: gsp.OpExecCancel,
		Payload: gsp.ExecCancelPayload{JobID: "c5b58e90-4c93-4a86-aac2-3639a20143d2"},
	})
	response := readTestMessage(t, client)
	payload := response["payload"].(map[string]any)
	if response["ok"] != true || payload["cancel_requested"] != false {
		t.Fatalf("cancel response = %#v; want a successful, unaccepted stop intent", response)
	}
	_ = client.Close()
	if err := <-serverDone; err != nil {
		t.Fatalf("Serve() after clean close = %v", err)
	}
}

func TestServerListsMoreThanOneClientPageAndReportsGeneration(t *testing.T) {
	root, rootPath := newServerTestWorkspaceAt(t)
	for index := 0; index < 101; index++ {
		name := fmt.Sprintf("entry-%03d", index)
		if err := os.WriteFile(filepath.Join(rootPath, name), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	client, guest := net.Pipe()
	serverDone := make(chan error, 1)
	go func() {
		serverDone <- Serve(guest, testServerConfig(root, &fakeJobManager{}))
	}()
	requestID := "4ca62f59-6f09-4919-9c51-299068a2b314"
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: requestID, Op: gsp.OpFSList,
		Payload: gsp.FSListPayload{Path: "/workspace", MaxEntries: workspace.MaxListEntries},
	})

	var entries []any
	var sequence float64
	for {
		message := readTestMessage(t, client)
		if message["type"] == "event" {
			if message["id"] != requestID || message["op"] != "fs.list.chunk" {
				t.Fatalf("list event = %#v", message)
			}
			payload := message["payload"].(map[string]any)
			if payload["seq"] != sequence {
				t.Fatalf("list chunk sequence = %v; want %v", payload["seq"], sequence)
			}
			sequence++
			entries = append(entries, payload["entries"].([]any)...)
			continue
		}
		if message["type"] != "response" || message["ok"] != true || message["id"] != requestID {
			t.Fatalf("list response = %#v", message)
		}
		payload := message["payload"].(map[string]any)
		if payload["total"] != float64(101) || len(entries) != 101 {
			t.Fatalf("list response total=%v entries=%d; want 101", payload["total"], len(entries))
		}
		generation, ok := payload["generation"].(string)
		if !ok || len(generation) != 64 {
			t.Fatalf("list generation = %#v; want a SHA-256 digest", payload["generation"])
		}
		break
	}
	_ = client.Close()
	if err := <-serverDone; err != nil {
		t.Fatalf("Serve() after clean close = %v", err)
	}
}

func TestServerSplitsDirectoryEventsToStayWithinFrameLimit(t *testing.T) {
	root, rootPath := newServerTestWorkspaceAt(t)
	for index := 0; index < 60; index++ {
		name := strings.Repeat("\x01", 240) + fmt.Sprintf("%015d", index)
		if err := os.WriteFile(filepath.Join(rootPath, name), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	client, guest := net.Pipe()
	serverDone := make(chan error, 1)
	go func() {
		serverDone <- Serve(guest, testServerConfig(root, &fakeJobManager{}))
	}()
	requestID := "4ca62f59-6f09-4919-9c51-299068a2b314"
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: requestID, Op: gsp.OpFSList,
		Payload: gsp.FSListPayload{Path: "/workspace", MaxEntries: workspace.MaxListEntries},
	})

	var totalEntries, chunks int
	for {
		message := readTestMessage(t, client)
		if message["type"] == "event" {
			payload := message["payload"].(map[string]any)
			chunkEntries := payload["entries"].([]any)
			if len(chunkEntries) == 0 || len(chunkEntries) > 100 {
				t.Fatalf("list chunk contained %d entries", len(chunkEntries))
			}
			totalEntries += len(chunkEntries)
			chunks++
			continue
		}
		if message["type"] != "response" || message["ok"] != true {
			t.Fatalf("list response = %#v", message)
		}
		if totalEntries != 60 || message["payload"].(map[string]any)["total"] != float64(60) {
			t.Fatalf("listed %d entries; response %#v; want 60", totalEntries, message)
		}
		break
	}
	if chunks < 2 {
		t.Fatalf("large JSON entries used %d chunks; want splitting under the frame byte limit", chunks)
	}
	_ = client.Close()
	if err := <-serverDone; err != nil {
		t.Fatalf("Serve() after clean close = %v", err)
	}
}

func TestServerCleansAnUncommittedTransferWhenTheControlStreamCloses(t *testing.T) {
	rootPath := t.TempDir()
	if err := os.Chmod(rootPath, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(rootPath, ".bocal-control", "staging"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(rootPath, ".bocal-control"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(rootPath, ".bocal-control", "staging"), 0o700); err != nil {
		t.Fatal(err)
	}
	root, err := workspace.NewRoot(rootPath, os.Getuid(), os.Getgid())
	if err != nil {
		t.Fatalf("NewRoot(): %v", err)
	}
	defer root.Close()

	client, guest := net.Pipe()
	serverDone := make(chan error, 1)
	go func() {
		serverDone <- Serve(guest, testServerConfig(root, &fakeJobManager{}))
	}()
	transferID := "1a8d3f73-18e8-4cf2-b48e-c12561f4bc78"
	sendTestRequest(t, client, gsp.Request{
		V: 2, Type: "request", ID: "4ca62f59-6f09-4919-9c51-299068a2b314", Op: gsp.OpFSWriteBegin,
		Payload: gsp.FSWriteBeginPayload{
			TransferID: transferID, Path: "/workspace/partial.bin", Overwrite: false,
			SizeBytes: 4, SHA256: "3a6eb0790f39ac87c94f3856b2dd2c5d110e6811602261a9a923d3bb23adc8b7",
		},
	})
	if response := readTestMessage(t, client); response["ok"] != true {
		t.Fatalf("begin response = %#v", response)
	}
	_ = client.Close()
	if err := <-serverDone; err != nil {
		t.Fatalf("Serve() after clean close = %v", err)
	}
	if _, err := os.Stat(filepath.Join(rootPath, ".bocal-control", "staging")); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(filepath.Join(rootPath, ".bocal-control", "staging"))
	if err != nil || len(entries) != 0 {
		t.Fatalf("staging entries after disconnect = %v, error %v; want empty", entries, err)
	}
}

type fakeJobManager struct {
	handle          *jobs.Handle
	startErr        error
	cancelErr       error
	cancelRequested bool
	started         int
	busy            bool
	closed          bool
}

func (m *fakeJobManager) Start(jobs.Request) (*jobs.Handle, error) {
	m.started++
	if m.startErr != nil {
		return nil, m.startErr
	}
	if m.handle == nil {
		return nil, errors.New("no fake job handle configured")
	}
	return m.handle, nil
}

func (m *fakeJobManager) Cancel(string) (bool, error) { return m.cancelRequested, m.cancelErr }
func (m *fakeJobManager) Busy() bool                  { return m.busy }
func (m *fakeJobManager) Close(context.Context) error {
	m.closed = true
	m.busy = false
	return nil
}

func newServerTestWorkspace(t *testing.T) *workspace.Root {
	root, _ := newServerTestWorkspaceAt(t)
	return root
}

func newServerTestWorkspaceAt(t *testing.T) (*workspace.Root, string) {
	t.Helper()
	rootPath := t.TempDir()
	if err := os.Chmod(rootPath, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(rootPath, ".bocal-control", "staging"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(rootPath, ".bocal-control"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(rootPath, ".bocal-control", "staging"), 0o700); err != nil {
		t.Fatal(err)
	}
	root, err := workspace.NewRoot(rootPath, os.Getuid(), os.Getgid())
	if err != nil {
		t.Fatalf("NewRoot(): %v", err)
	}
	t.Cleanup(func() {
		if err := root.Close(); err != nil {
			t.Errorf("Root.Close(): %v", err)
		}
	})
	return root, rootPath
}

func sendTestRequest(t *testing.T, writer io.Writer, request gsp.Request) {
	t.Helper()
	payload, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	if err := gsp.WriteFrame(writer, payload); err != nil {
		t.Fatalf("WriteFrame(): %v", err)
	}
}

func readTestMessage(t *testing.T, reader io.Reader) map[string]any {
	t.Helper()
	_ = reader.(net.Conn).SetReadDeadline(time.Now().Add(2 * time.Second))
	frame, err := gsp.ReadFrame(reader)
	if err != nil {
		t.Fatalf("ReadFrame(): %v", err)
	}
	var message map[string]any
	if err := json.Unmarshal(frame, &message); err != nil {
		t.Fatalf("json.Unmarshal(): %v", err)
	}
	return message
}
