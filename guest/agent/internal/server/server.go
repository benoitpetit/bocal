//go:build linux

package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"sync"
	"time"

	"bocal/guest/agent/internal/gsp"
	"bocal/guest/agent/internal/jobs"
	"bocal/guest/agent/internal/workspace"
)

const defaultTransferIdleTimeout = 2 * time.Minute
const guestShutdownTimeout = 3 * time.Second

var errShutdownComplete = errors.New("guest shutdown complete")

type JobManager interface {
	Start(jobs.Request) (*jobs.Handle, error)
	Cancel(string) (bool, error)
	Busy() bool
	Close(context.Context) error
}

type Config struct {
	ProtocolVersion     string
	RuntimeID           string
	GuestArch           string
	ImageID             string
	ImageDigest         string
	Workspace           *workspace.Root
	NetSocketPath       string
	Jobs                JobManager
	TransferIdleTimeout time.Duration
	Shutdown            func() error
}

type transferState struct {
	id         string
	size       int64
	digest     string
	file       *workspace.Transfer
	timer      *time.Timer
	generation uint64
}

type Server struct {
	portRelays *portRelaySet
	connection  io.ReadWriteCloser
	netListener net.Listener
	config      Config
	writeMu    sync.Mutex
	writeErr   error
	closeOnce  sync.Once
	transferMu sync.Mutex
	transfer   *transferState
}

type response struct {
	V       int        `json:"v"`
	Type    string     `json:"type"`
	ID      string     `json:"id"`
	OK      bool       `json:"ok"`
	Payload any        `json:"payload,omitempty"`
	Error   *errorInfo `json:"error,omitempty"`
}

type errorInfo struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}

type event struct {
	V       int    `json:"v"`
	Type    string `json:"type"`
	ID      string `json:"id"`
	Op      string `json:"op"`
	Payload any    `json:"payload"`
}

type execResponse struct {
	JobID           string           `json:"job_id"`
	ExitCode        *int             `json:"exit_code"`
	Signal          *int             `json:"signal"`
	Termination     jobs.Termination `json:"termination"`
	StdoutBytes     int64            `json:"stdout_bytes"`
	StderrBytes     int64            `json:"stderr_bytes"`
	StdoutTruncated bool             `json:"stdout_truncated"`
	StderrTruncated bool             `json:"stderr_truncated"`
}

type fsReadResponse struct {
	SizeBytes int64  `json:"size_bytes"`
	SHA256    string `json:"sha256"`
}

type fsWriteBeginResponse struct {
	TransferID string `json:"transfer_id"`
}

type fsWriteChunkResponse struct {
	TransferID string `json:"transfer_id"`
	Sequence   uint32 `json:"seq"`
}

type fsWriteCommitResponse struct {
	SizeBytes int64  `json:"size_bytes"`
	SHA256    string `json:"sha256"`
}

type fsListResponse struct {
	Total      int    `json:"total"`
	Generation string `json:"generation"`
}

func Serve(connection io.ReadWriteCloser, config Config) error {
	if config.ProtocolVersion == "" {
		config.ProtocolVersion = gsp.ProtocolV02
	}
	if connection == nil || config.Workspace == nil || config.Jobs == nil ||
		config.ImageID == "" || len(config.ImageID) > 128 || !validImageDigest(config.ImageDigest) ||
		config.GuestArch == "" || len(config.GuestArch) > 32 ||
		config.ProtocolVersion != gsp.ProtocolV02 || config.RuntimeID == "" ||
		len(config.RuntimeID) > 64 || config.GuestArch != "aarch64" || config.Shutdown == nil {
		return errors.New("invalid guest GSP server configuration")
	}
	if config.TransferIdleTimeout <= 0 {
		config.TransferIdleTimeout = defaultTransferIdleTimeout
	}
	server := &Server{
		portRelays: newPortRelaySet(),
		connection: connection,
		config:     config,
	}
	defer connection.Close()
	defer server.abortTransfer()
	defer server.portRelays.closeAll()
	bridge, err := server.startNetBridge(config.NetSocketPath)
	if err != nil {
		return err
	}

	defer func() {
		bridge.close()
		if server.netListener != nil {
			_ = server.netListener.Close()
		}
	}()
	for {
		frame, err := gsp.ReadFrame(connection)
		if err != nil {
			if writeErr := server.getWriteError(); writeErr != nil {
				return writeErr
			}
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrClosedPipe) {
				return nil
			}
			return err
		}
		var envelope struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(frame, &envelope); err != nil {
			return err
		}
		if envelope.Type == "response" {
			response, err := gsp.DecodeNetResponse(frame)
			if err != nil {
				return err
			}
			bridge.resolve(response)
			continue
		}
		request, err := gsp.DecodeRequest(frame)
		if err != nil {
			return err
		}
		if request.V != server.protocolNumber() {
			return gsp.ErrInvalidMessage
		}
		if request.Op == gsp.OpExecStart {
			if err := server.startExec(request); err != nil {
				if writeErr := server.sendError(request.ID, err); writeErr != nil {
					return writeErr
				}
			}
			continue
		}
		if err := server.dispatch(request); err != nil {
			if errors.Is(err, errShutdownComplete) {
				return nil
			}
			return err
		}
	}
}

func (s *Server) dispatch(request gsp.Request) error {
	if request.Op == gsp.OpRuntimeShutdown {
		return s.shutdown(request.ID)
	}
	switch payload := request.Payload.(type) {
	case gsp.HelloPayload:
		response := map[string]any{
			"guest_protocol": s.config.ProtocolVersion,
			"host_challenge": payload.HostChallenge,
			"image_id":       s.config.ImageID,
			"image_digest":   s.config.ImageDigest,
			"capabilities":   []string{"shell.exec", "shell.cancel", "fs.read", "fs.write", "fs.list", "network.none"},
		}
		response["runtime"] = s.config.RuntimeID
		response["guest_arch"] = s.config.GuestArch
		return s.sendResponse(request.ID, true, response, nil)
	case gsp.EmptyPayload:
		return s.sendResponse(request.ID, true, struct{}{}, nil)
	case gsp.ExecCancelPayload:
		accepted, err := s.config.Jobs.Cancel(payload.JobID)
		if err != nil {
			return s.sendError(request.ID, err)
		}
		return s.sendResponse(request.ID, true, map[string]any{
			"job_id": payload.JobID, "cancel_requested": accepted,
		}, nil)
	case gsp.FSReadPayload:
		return s.readFile(request.ID, payload)
	case gsp.PortClosePayload:
		s.portRelays.close(payload.RelayID)
		return s.sendResponse(request.ID, true, map[string]bool{"closed": true}, nil)
	case gsp.PortPublishPayload:
		if err := s.publishPort(request.ID, payload); err != nil {
			return err
		}
		return nil
	case gsp.PortDataPayload:
		if err := s.portRelays.write(payload); err != nil {
			return s.sendError(request.ID, err)
		}
		return nil
	case gsp.FSListPayload:
		return s.listDirectory(request.ID, payload)
	case gsp.FSWriteBeginPayload:
		return s.beginWrite(request.ID, payload)
	case gsp.FSWriteChunkPayload:
		return s.writeChunk(request.ID, payload)
	case gsp.TransferPayload:
		if request.Op == gsp.OpFSWriteCommit {
			return s.commitWrite(request.ID, payload)
		}
		return s.abortWrite(request.ID, payload)
	default:
		return s.sendError(request.ID, gsp.ErrInvalidMessage)
	}
}

func (s *Server) startExec(request gsp.Request) error {
	payload, ok := request.Payload.(gsp.ExecStartPayload)
	if !ok {
		return gsp.ErrInvalidMessage
	}
	s.transferMu.Lock()
	transferActive := s.transfer != nil
	s.transferMu.Unlock()
	if transferActive {
		return workspace.ErrTransferActive
	}
	handle, err := s.config.Jobs.Start(payload)
	if err != nil {
		return err
	}
	go s.forwardExec(request.ID, handle)
	return nil
}

func (s *Server) forwardExec(requestID string, handle *jobs.Handle) {
	var writeErr error
	for chunk := range handle.Events {
		if writeErr == nil {
			writeErr = s.send(event{
				V: s.protocolNumber(), Type: "event", ID: requestID, Op: "exec.chunk", Payload: chunk,
			})
		}
	}
	result, ok := <-handle.Result
	if !ok {
		if writeErr == nil {
			_ = s.sendError(requestID, jobs.ErrRuntimeLost)
		}
		return
	}
	if writeErr == nil {
		_ = s.sendResponse(requestID, true, execResponse{
			JobID:           result.JobID,
			ExitCode:        result.ExitCode,
			Signal:          result.Signal,
			Termination:     result.Termination,
			StdoutBytes:     result.StdoutBytes,
			StderrBytes:     result.StderrBytes,
			StdoutTruncated: result.StdoutTruncated,
			StderrTruncated: result.StderrTruncated,
		}, nil)
	}
}

func (s *Server) readFile(requestID string, payload gsp.FSReadPayload) error {
	data, err := s.config.Workspace.Read(workspacePath(payload.Path), payload.MaxBytes)
	if err != nil {
		return s.sendError(requestID, err)
	}
	for sequence, offset := uint32(0), 0; offset < len(data); sequence, offset = sequence+1, offset+workspace.MaxChunkBytes {
		end := offset + workspace.MaxChunkBytes
		if end > len(data) {
			end = len(data)
		}
		if err := s.send(event{
			V: s.protocolNumber(), Type: "event", ID: requestID, Op: "fs.read.chunk",
			Payload: map[string]any{"seq": sequence, "data_b64": data[offset:end]},
		}); err != nil {
			return err
		}
	}
	digest := sha256.Sum256(data)
	return s.sendResponse(requestID, true, fsReadResponse{
		SizeBytes: int64(len(data)), SHA256: hex.EncodeToString(digest[:]),
	}, nil)
}

func (s *Server) listDirectory(requestID string, payload gsp.FSListPayload) error {
	entries, generation, err := s.config.Workspace.ListSnapshot(workspacePath(payload.Path), int(payload.MaxEntries))
	if err != nil {
		return s.sendError(requestID, err)
	}
	if err := s.sendListChunks(requestID, entries); err != nil {
		return err
	}
	return s.sendResponse(requestID, true, fsListResponse{Total: len(entries), Generation: generation}, nil)
}

func (s *Server) sendListChunks(requestID string, entries []workspace.Entry) error {
	chunk := make([]workspace.Entry, 0, 100)
	var sequence uint32
	flush := func() error {
		if len(chunk) == 0 {
			return nil
		}
		if err := s.send(event{
			V: s.protocolNumber(), Type: "event", ID: requestID, Op: "fs.list.chunk",
			Payload: map[string]any{"seq": sequence, "entries": chunk},
		}); err != nil {
			return err
		}
		sequence++
		chunk = chunk[:0]
		return nil
	}
	for _, entry := range entries {
		if len(chunk) == cap(chunk) {
			if err := flush(); err != nil {
				return err
			}
		}
		candidate := append(chunk, entry)
		message := event{
			V: s.protocolNumber(), Type: "event", ID: requestID, Op: "fs.list.chunk",
			Payload: map[string]any{"seq": sequence, "entries": candidate},
		}
		data, err := json.Marshal(message)
		if err != nil {
			return err
		}
		if len(data) > gsp.MaxPayloadBytes {
			if len(chunk) == 0 {
				return errors.New("directory entry exceeds the GSP frame limit")
			}
			if err := flush(); err != nil {
				return err
			}
			candidate = append(chunk, entry)
			message.Payload = map[string]any{"seq": sequence, "entries": candidate}
			data, err = json.Marshal(message)
			if err != nil {
				return err
			}
			if len(data) > gsp.MaxPayloadBytes {
				return errors.New("directory entry exceeds the GSP frame limit")
			}
		}
		chunk = candidate
	}
	return flush()
}

func (s *Server) beginWrite(requestID string, payload gsp.FSWriteBeginPayload) error {
	if s.config.Jobs.Busy() {
		return s.sendError(requestID, jobs.ErrJobActive)
	}
	s.transferMu.Lock()
	defer s.transferMu.Unlock()
	if s.transfer != nil {
		return s.sendError(requestID, workspace.ErrTransferActive)
	}
	var transfer *workspace.Transfer
	var err error
	if payload.Append {
		if !payload.Overwrite {
			return s.sendError(requestID, workspace.ErrInvalidArgument)
		}
		transfer, err = s.config.Workspace.BeginWriteAppend(
			workspacePath(payload.Path), payload.SizeBytes, payload.SHA256,
		)
	} else {
		transfer, err = s.config.Workspace.BeginWrite(
			workspacePath(payload.Path), payload.Overwrite, payload.SizeBytes, payload.SHA256,
		)
	}
	if err != nil {
		return s.sendError(requestID, err)
	}
	state := &transferState{
		id: payload.TransferID, size: payload.SizeBytes, digest: payload.SHA256, file: transfer,
	}
	s.transfer = state
	s.scheduleTransferExpiryLocked(state)
	return s.sendResponse(requestID, true, fsWriteBeginResponse{TransferID: payload.TransferID}, nil)
}

func (s *Server) writeChunk(requestID string, payload gsp.FSWriteChunkPayload) error {
	s.transferMu.Lock()
	defer s.transferMu.Unlock()
	state := s.transfer
	if state == nil || state.id != payload.TransferID {
		return s.sendError(requestID, workspace.ErrTransferClosed)
	}
	data, err := gsp.DecodeBase64Chunk(payload.DataB64)
	if err != nil {
		s.dropTransferLocked(state)
		return s.sendError(requestID, workspace.ErrChunkTooLarge)
	}
	if err := state.file.WriteChunk(payload.Seq, data); err != nil {
		s.dropTransferLocked(state)
		return s.sendError(requestID, err)
	}
	s.scheduleTransferExpiryLocked(state)
	return s.sendResponse(requestID, true, fsWriteChunkResponse{
		TransferID: payload.TransferID, Sequence: payload.Seq,
	}, nil)
}

func (s *Server) commitWrite(requestID string, payload gsp.TransferPayload) error {
	s.transferMu.Lock()
	defer s.transferMu.Unlock()
	state := s.transfer
	if state == nil || state.id != payload.TransferID {
		return s.sendError(requestID, workspace.ErrTransferClosed)
	}
	if err := state.file.Commit(); err != nil {
		s.dropTransferLocked(state)
		return s.sendError(requestID, err)
	}
	state.timer.Stop()
	s.transfer = nil
	return s.sendResponse(requestID, true, fsWriteCommitResponse{
		SizeBytes: state.size, SHA256: state.digest,
	}, nil)
}

func (s *Server) abortWrite(requestID string, payload gsp.TransferPayload) error {
	s.transferMu.Lock()
	defer s.transferMu.Unlock()
	if state := s.transfer; state != nil && state.id == payload.TransferID {
		s.dropTransferLocked(state)
	}
	return s.sendResponse(requestID, true, fsWriteBeginResponse{TransferID: payload.TransferID}, nil)
}

func (s *Server) scheduleTransferExpiryLocked(state *transferState) {
	state.generation++
	generation := state.generation
	if state.timer != nil {
		state.timer.Stop()
	}
	state.timer = time.AfterFunc(s.config.TransferIdleTimeout, func() {
		s.expireTransfer(state, generation)
	})
}

func (s *Server) expireTransfer(state *transferState, generation uint64) {
	s.transferMu.Lock()
	defer s.transferMu.Unlock()
	if s.transfer == state && state.generation == generation {
		s.dropTransferLocked(state)
	}
}

func (s *Server) dropTransferLocked(state *transferState) {
	state.generation++
	state.timer.Stop()
	_ = state.file.Abort()
	if s.transfer == state {
		s.transfer = nil
	}
}

func (s *Server) abortTransfer() {
	s.transferMu.Lock()
	defer s.transferMu.Unlock()
	if s.transfer != nil {
		s.dropTransferLocked(s.transfer)
	}
}

func (s *Server) publishPort(requestID string, payload gsp.PortPublishPayload) error {
	relayID, err := newRequestID()
	if err != nil {
		return s.sendError(requestID, err)
	}
	ready := make(chan struct{})
	if err := s.portRelays.publish(relayID, payload.GuestPort, s, ready); err != nil {
		return s.sendError(requestID, err)
	}
	err = s.sendResponse(requestID, true, struct {
		RelayID string `json:"relay_id"`
	}{RelayID: relayID}, nil)
	close(ready)
	return err
}

func (s *Server) sendError(id string, err error) error {
	info := errorFor(err)
	return s.sendResponse(id, false, nil, &info)
}

func (s *Server) sendResponse(id string, ok bool, payload any, info *errorInfo) error {
	return s.send(response{V: s.protocolNumber(), Type: "response", ID: id, OK: ok, Payload: payload, Error: info})
}

func (s *Server) shutdown(requestID string) error {
	ctx, cancel := context.WithTimeout(context.Background(), guestShutdownTimeout)
	defer cancel()
	if err := s.config.Jobs.Close(ctx); err != nil {
		if writeErr := s.sendError(requestID, err); writeErr != nil {
			return writeErr
		}
		return err
	}
	if err := s.sendResponse(requestID, true, map[string]bool{"shutdown_started": true}, nil); err != nil {
		return err
	}
	if err := s.config.Shutdown(); err != nil {
		return err
	}
	return errShutdownComplete
}

func (s *Server) protocolNumber() int {
	return 2
}

func (s *Server) send(message any) error {
	data, err := json.Marshal(message)
	if err != nil {
		return err
	}
	s.writeMu.Lock()
	if s.writeErr != nil {
		err = s.writeErr
	} else {
		err = gsp.WriteFrame(s.connection, data)
		if err != nil {
			s.writeErr = err
		}
	}
	s.writeMu.Unlock()
	if err != nil {
		s.closeOnce.Do(func() { _ = s.connection.Close() })
	}
	return err
}

func (s *Server) getWriteError() error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.writeErr
}

func workspacePath(path string) string {
	if path == "/workspace" {
		return ""
	}
	return path[len("/workspace/"):]
}

func errorFor(err error) errorInfo {
	switch {
	case errors.Is(err, jobs.ErrJobActive), errors.Is(err, workspace.ErrTransferActive):
		return errorInfo{Code: "BUSY", Message: "A guest operation is active", Retryable: true}
	case errors.Is(err, jobs.ErrRuntimeLost):
		return errorInfo{Code: "RUNTIME_LOST", Message: "Guest process stop is unconfirmed", Retryable: false}
	case errors.Is(err, jobs.ErrCgroupUnavailable):
		return errorInfo{Code: "RUNTIME_UNAVAILABLE", Message: "Required guest controls are unavailable", Retryable: false}
	case errors.Is(err, jobs.ErrManagerClosed):
		return errorInfo{Code: "RUNTIME_UNAVAILABLE", Message: "Guest job manager is closed", Retryable: false}
	case errors.Is(err, jobs.ErrJobNotFound):
		return errorInfo{Code: "NOT_FOUND", Message: "Guest job was not found", Retryable: false}
	case errors.Is(err, workspace.ErrFileNotFound):
		return errorInfo{Code: "FILE_NOT_FOUND", Message: "Workspace file was not found", Retryable: false}
	case errors.Is(err, workspace.ErrFileExists):
		return errorInfo{Code: "FILE_EXISTS", Message: "Workspace file already exists", Retryable: false}
	case errors.Is(err, workspace.ErrPathDenied):
		return errorInfo{Code: "PATH_DENIED", Message: "Workspace path is not allowed", Retryable: false}
	case errors.Is(err, workspace.ErrTooLarge), errors.Is(err, workspace.ErrTooManyEntries):
		return errorInfo{Code: "QUOTA_EXCEEDED", Message: "Workspace size limit exceeded", Retryable: false}
	case errors.Is(err, workspace.ErrConflict):
		return errorInfo{Code: "CONFLICT", Message: "Workspace changed during the operation", Retryable: true}
	case errors.Is(err, workspace.ErrInvalidArgument), errors.Is(err, workspace.ErrChunkSequence),
		errors.Is(err, workspace.ErrChunkTooLarge), errors.Is(err, workspace.ErrIncompleteTransfer),
		errors.Is(err, workspace.ErrDigestMismatch), errors.Is(err, workspace.ErrTransferClosed),
		errors.Is(err, jobs.ErrInvalidRequest), errors.Is(err, jobs.ErrInvalidEnvironment):
		return errorInfo{Code: "INVALID_ARGUMENT", Message: "Guest operation arguments are invalid", Retryable: false}
	default:
		return errorInfo{Code: "INTERNAL", Message: "Guest operation failed", Retryable: false}
	}
}

func validImageDigest(value string) bool {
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
