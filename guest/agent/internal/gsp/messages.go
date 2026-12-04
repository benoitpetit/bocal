package gsp

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"strings"
	"unicode/utf8"
)

type Operation string

const (
	ProtocolV02                 = "GSP/0.2"
	OpHello           Operation = "hello"
	OpPing            Operation = "ping"
	OpExecStart       Operation = "exec.start"
	OpExecCancel      Operation = "exec.cancel"
	OpFSRead          Operation = "fs.read"
	OpFSWriteBegin    Operation = "fs.write.begin"
	OpFSWriteChunk    Operation = "fs.write.chunk"
	OpFSWriteCommit   Operation = "fs.write.commit"
	OpFSWriteAbort    Operation = "fs.write.abort"
	OpFSList          Operation = "fs.list"
	OpPortClose       Operation = "port.close"
	OpPortPublish     Operation = "port.publish"
	OpPortData        Operation = "port.data"
	OpPortWrite       Operation = "port.write"
	OpNetRequest      Operation = "net.request"
	OpRuntimeShutdown Operation = "runtime.shutdown"
)

type Request struct {
	V       int       `json:"v"`
	Type    string    `json:"type"`
	ID      string    `json:"id"`
	Op      Operation `json:"op"`
	Payload any       `json:"payload"`
}

type EmptyPayload struct{}

type HelloPayload struct {
	HostChallenge string `json:"host_challenge"`
	GuestProtocol string `json:"guest_protocol"`
	ImageID       string `json:"image_id"`
	ImageDigest   string `json:"image_digest"`
}

type ExecStartPayload struct {
	JobID          string            `json:"job_id"`
	Command        string            `json:"command"`
	CWD            string            `json:"cwd"`
	Env            map[string]string `json:"env"`
	TimeoutMS      int64             `json:"timeout_ms"`
	MaxOutputBytes int64             `json:"max_output_bytes"`
	Root           bool              `json:"root,omitempty"`
}

type ExecCancelPayload struct {
	JobID string `json:"job_id"`
}

type FSReadPayload struct {
	Path     string `json:"path"`
	MaxBytes int64  `json:"max_bytes"`
}

type FSWriteBeginPayload struct {
	TransferID string `json:"transfer_id"`
	Path       string `json:"path"`
	Overwrite  bool   `json:"overwrite"`
	Append     bool   `json:"append,omitempty"`
	SizeBytes  int64  `json:"size_bytes"`
	SHA256     string `json:"sha256"`
}

type FSWriteChunkPayload struct {
	TransferID string `json:"transfer_id"`
	Seq        uint32 `json:"seq"`
	DataB64    string `json:"data_b64"`
}

type TransferPayload struct {
	TransferID string `json:"transfer_id"`
}

type PortClosePayload struct {
	RelayID string `json:"relay_id"`
}

type PortPublishPayload struct {
	GuestPort uint32 `json:"guest_port"`
}

type PortDataPayload struct {
	RelayID string `json:"relay_id"`
	Seq     uint32 `json:"seq"`
	DataB64 string `json:"data_b64"`
}

type FSListPayload struct {
	Path       string `json:"path"`
	MaxEntries int64  `json:"max_entries"`
}

type NetRequestEventPayload struct {
	URL       string `json:"url"`
	Method    string `json:"method"`
	TimeoutMS int64  `json:"timeout_ms"`
}

type NetResponsePayload struct {
	Status      int    `json:"status"`
	ContentType string `json:"content_type"`
	BodyB64     string `json:"body_b64"`
}

type ResponseError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}

type NetResponse struct {
	ID      string
	OK      bool
	Payload NetResponsePayload
	Error   *ResponseError
}

type netResponseEnvelope struct {
	V       int             `json:"v"`
	Type    string          `json:"type"`
	ID      string          `json:"id"`
	OK      bool            `json:"ok"`
	Payload json.RawMessage `json:"payload"`
	Error   *ResponseError  `json:"error"`
}

// DecodeNetResponse validates a host response to a guest-initiated net.request.
func DecodeNetResponse(data []byte) (NetResponse, error) {
	if len(data) == 0 || len(data) > MaxPayloadBytes || !utf8.Valid(data) {
		return NetResponse{}, fmt.Errorf("%w: invalid net response frame", ErrInvalidMessage)
	}
	if err := validateJSONDocument(data); err != nil {
		return NetResponse{}, fmt.Errorf("%w: %v", ErrInvalidMessage, err)
	}
	var envelope netResponseEnvelope
	if err := decodeStrictJSON(data, &envelope); err != nil {
		return NetResponse{}, fmt.Errorf("%w: %v", ErrInvalidMessage, err)
	}
	if envelope.V != 2 || envelope.Type != "response" || !validUUID(envelope.ID) {
		return NetResponse{}, fmt.Errorf("%w: unsupported net response envelope", ErrInvalidMessage)
	}
	response := NetResponse{ID: envelope.ID, OK: envelope.OK, Error: envelope.Error}
	if envelope.OK {
		if err := decodeStrictJSON(envelope.Payload, &response.Payload); err != nil {
			return NetResponse{}, fmt.Errorf("%w: %v", ErrInvalidMessage, err)
		}
		if response.Payload.Status < 100 || response.Payload.Status > 599 ||
			!validUTF8Length(response.Payload.ContentType, 256) ||
			len(response.Payload.BodyB64) > 43_692 {
			return NetResponse{}, fmt.Errorf("%w: invalid net response payload", ErrInvalidMessage)
		}
		decoded, err := base64.StdEncoding.Strict().DecodeString(response.Payload.BodyB64)
		if err != nil || len(decoded) > 32_768 ||
			base64.StdEncoding.EncodeToString(decoded) != response.Payload.BodyB64 {
			return NetResponse{}, fmt.Errorf("%w: invalid net response body", ErrInvalidMessage)
		}
	} else if envelope.Error == nil || envelope.Error.Code == "" || envelope.Error.Message == "" ||
		!validUTF8Length(envelope.Error.Code, 64) || !validUTF8Length(envelope.Error.Message, 1024) {
		return NetResponse{}, fmt.Errorf("%w: invalid net response error", ErrInvalidMessage)
	}
	return response, nil
}

type requestEnvelope struct {
	V       int             `json:"v"`
	Type    string          `json:"type"`
	ID      string          `json:"id"`
	Op      Operation       `json:"op"`
	Payload json.RawMessage `json:"payload"`
}

var (
	uuidPattern    = regexp.MustCompile(`(?i)^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$`)
	sha256Pattern  = regexp.MustCompile(`^[a-f0-9]{64}$`)
	envNamePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
	reservedEnv    = map[string]struct{}{
		"PATH": {}, "HOME": {}, "SHELL": {}, "TMPDIR": {}, "PWD": {}, "OLDPWD": {}, "IFS": {},
		"ENV": {}, "BASH_ENV": {}, "BASHOPTS": {}, "SHELLOPTS": {}, "BASH_XTRACEFD": {},
		"CDPATH": {}, "GLOBIGNORE": {}, "PROMPT_COMMAND": {}, "LD_PRELOAD": {}, "LD_LIBRARY_PATH": {},
		"LD_AUDIT": {}, "LD_DEBUG": {}, "LD_BIND_NOW": {}, "LD_ORIGIN_PATH": {}, "GCONV_PATH": {},
		"NODE_OPTIONS": {}, "NODE_PATH": {}, "PYTHONPATH": {}, "PYTHONHOME": {}, "LANG": {},
		"LC_ALL": {}, "LC_CTYPE": {}, "LC_MESSAGES": {}, "TZ": {},
	}
)

// DecodeRequest validates a complete GSP request payload and returns its
// operation-specific, strictly decoded payload. Callers should only pass a
// body obtained from ReadFrame; the limit is checked again for safe direct use.
func DecodeRequest(data []byte) (Request, error) {
	if len(data) == 0 {
		return Request{}, fmt.Errorf("%w: empty payload", ErrInvalidMessage)
	}
	if len(data) > MaxPayloadBytes {
		return Request{}, fmt.Errorf("%w: payload too large", ErrInvalidMessage)
	}
	if !utf8.Valid(data) {
		return Request{}, fmt.Errorf("%w: payload is not valid UTF-8", ErrInvalidMessage)
	}
	if err := validateJSONDocument(data); err != nil {
		return Request{}, fmt.Errorf("%w: %v", ErrInvalidMessage, err)
	}

	var envelope requestEnvelope
	if err := decodeStrictJSON(data, &envelope); err != nil {
		return Request{}, fmt.Errorf("%w: %v", ErrInvalidMessage, err)
	}
	if envelope.V != 2 || envelope.Type != "request" || !validUUID(envelope.ID) {
		return Request{}, fmt.Errorf("%w: unsupported request envelope", ErrInvalidMessage)
	}
	if len(envelope.Payload) == 0 || bytes.Equal(bytes.TrimSpace(envelope.Payload), []byte("null")) {
		return Request{}, fmt.Errorf("%w: missing payload", ErrInvalidMessage)
	}

	decoded, err := decodeRequestPayload(envelope.V, envelope.Op, envelope.Payload)
	if err != nil {
		return Request{}, fmt.Errorf("%w: %v", ErrInvalidMessage, err)
	}
	return Request{
		V:       envelope.V,
		Type:    envelope.Type,
		ID:      envelope.ID,
		Op:      envelope.Op,
		Payload: decoded,
	}, nil
}

func decodeRequestPayload(version int, operation Operation, payload []byte) (any, error) {
	if version != 2 {
		return nil, fmt.Errorf("unsupported GSP version")
	}
	fields, knownOperation := requestPayloadFields(operation)
	if !knownOperation {
		return nil, fmt.Errorf("unknown request operation %q", operation)
	}
	if err := requireObjectFields(payload, fields...); err != nil {
		return nil, err
	}

	switch operation {
	case OpHello:
		var value HelloPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		if !validUUID(value.HostChallenge) || value.GuestProtocol != ProtocolV02 ||
			!validUTF8Length(value.ImageID, 128) || !validSHA256(value.ImageDigest) {
			return nil, fmt.Errorf("invalid hello payload")
		}
		return value, nil
	case OpPing:
		var value EmptyPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		return value, nil
	case OpRuntimeShutdown:
		var value EmptyPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		return value, nil
	case OpExecStart:
		var value ExecStartPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		if !validUUID(value.JobID) || !validUTF8Length(value.Command, 16_384) || strings.ContainsRune(value.Command, '\x00') ||
			!validGuestDirectoryPath(value.CWD) || value.Env == nil || len(value.Env) > 32 ||
			value.TimeoutMS < 1 || value.TimeoutMS > 60_000 ||
			value.MaxOutputBytes < 1 || value.MaxOutputBytes > 262_144 {
			return nil, fmt.Errorf("invalid exec.start payload")
		}
		var envBytes int
		for name, content := range value.Env {
			if !envNamePattern.MatchString(name) || !validUTF8Length(content, 4_096) {
				return nil, fmt.Errorf("invalid exec.start environment")
			}
			if _, reserved := reservedEnv[name]; reserved {
				return nil, fmt.Errorf("reserved exec.start environment name")
			}
			envBytes += len(name) + len(content)
		}
		if envBytes > 16_384 {
			return nil, fmt.Errorf("exec.start environment exceeds byte limit")
		}
		return value, nil
	case OpExecCancel:
		var value ExecCancelPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		if !validUUID(value.JobID) {
			return nil, fmt.Errorf("invalid exec.cancel payload")
		}
		return value, nil
	case OpFSRead:
		var value FSReadPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		if !validGuestFilePath(value.Path) || value.MaxBytes < 1 || value.MaxBytes > 4_194_304 {
			return nil, fmt.Errorf("invalid fs.read payload")
		}
		return value, nil
	case OpFSWriteBegin:
		var value FSWriteBeginPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		if !validUUID(value.TransferID) || !validGuestFilePath(value.Path) ||
			value.SizeBytes < 0 || value.SizeBytes > 4_194_304 || !validSHA256(value.SHA256) {
			return nil, fmt.Errorf("invalid fs.write.begin payload")
		}
		return value, nil
	case OpFSWriteChunk:
		var value FSWriteChunkPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		if !validUUID(value.TransferID) || len(value.DataB64) > 21_848 {
			return nil, fmt.Errorf("invalid fs.write.chunk payload")
		}
		decoded, err := base64.StdEncoding.Strict().DecodeString(value.DataB64)
		if err != nil || len(decoded) > 16_384 || base64.StdEncoding.EncodeToString(decoded) != value.DataB64 {
			return nil, fmt.Errorf("invalid fs.write.chunk base64")
		}
		return value, nil
	case OpPortPublish:
		var value PortPublishPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		return value, nil // range is enforced by the server handler, which replies with an error

	case OpPortClose:
		var value PortClosePayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		if !validUUID(value.RelayID) {
			return nil, fmt.Errorf("invalid port.close relay id")
		}
		return value, nil
	case OpPortWrite:
		var value PortDataPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		// Bounds are enforced by the relay handler, which replies with a GSP error.
		return value, nil
	case OpFSWriteCommit, OpFSWriteAbort:
		var value TransferPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		if !validUUID(value.TransferID) {
			return nil, fmt.Errorf("invalid transfer payload")
		}
		return value, nil
	case OpFSList:
		var value FSListPayload
		if err := decodeStrictJSON(payload, &value); err != nil {
			return nil, err
		}
		if !validGuestDirectoryPath(value.Path) || value.MaxEntries < 1 || value.MaxEntries > 4096 {
			return nil, fmt.Errorf("invalid fs.list payload")
		}
		return value, nil
	default:
		return nil, fmt.Errorf("unknown request operation %q", operation)
	}
}

func requestPayloadFields(operation Operation) ([]string, bool) {
	switch operation {
	case OpHello:
		return []string{"host_challenge", "guest_protocol", "image_id", "image_digest"}, true
	case OpPing:
		return nil, true
	case OpExecStart:
		return []string{"job_id", "command", "cwd", "env", "timeout_ms", "max_output_bytes"}, true
	case OpExecCancel:
		return []string{"job_id"}, true
	case OpFSRead:
		return []string{"path", "max_bytes"}, true
	case OpFSWriteBegin:
		return []string{"transfer_id", "path", "overwrite", "size_bytes", "sha256"}, true
	case OpFSWriteChunk:
		return []string{"transfer_id", "seq", "data_b64"}, true
	case OpPortPublish:
		return []string{"guest_port"}, true
	case OpPortClose:
		return []string{"relay_id"}, true
	case OpPortWrite:
		return []string{"relay_id", "seq", "data_b64"}, true
	case OpFSWriteCommit, OpFSWriteAbort:
		return []string{"transfer_id"}, true
	case OpFSList:
		return []string{"path", "max_entries"}, true
	case OpRuntimeShutdown:
		return nil, true
	default:
		return nil, false
	}
}

func requireObjectFields(data []byte, fields ...string) error {
	var values map[string]json.RawMessage
	if err := json.Unmarshal(data, &values); err != nil || values == nil {
		return fmt.Errorf("payload must be a JSON object")
	}
	for _, field := range fields {
		value, exists := values[field]
		if !exists || bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return fmt.Errorf("missing or null payload field %q", field)
		}
	}
	return nil
}

func decodeStrictJSON(data []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		if err == nil {
			return fmt.Errorf("multiple JSON values")
		}
		return err
	}
	return nil
}

func validateJSONDocument(data []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if err := walkJSONValue(decoder, 0); err != nil {
		return err
	}
	if _, err := decoder.Token(); err != io.EOF {
		if err == nil {
			return fmt.Errorf("multiple JSON values")
		}
		return err
	}
	return nil
}

func walkJSONValue(decoder *json.Decoder, depth int) error {
	if depth > 64 {
		return fmt.Errorf("JSON nesting exceeds limit")
	}
	token, err := decoder.Token()
	if err != nil {
		return err
	}
	delimiter, isDelimiter := token.(json.Delim)
	if !isDelimiter {
		return nil
	}
	switch delimiter {
	case '{':
		seen := make(map[string]struct{})
		for decoder.More() {
			keyToken, err := decoder.Token()
			if err != nil {
				return err
			}
			key, ok := keyToken.(string)
			if !ok {
				return fmt.Errorf("object key is not a string")
			}
			if _, duplicate := seen[key]; duplicate {
				return fmt.Errorf("duplicate JSON object key")
			}
			seen[key] = struct{}{}
			if err := walkJSONValue(decoder, depth+1); err != nil {
				return err
			}
		}
		closing, err := decoder.Token()
		if err != nil || closing != json.Delim('}') {
			return fmt.Errorf("unterminated JSON object")
		}
	case '[':
		for decoder.More() {
			if err := walkJSONValue(decoder, depth+1); err != nil {
				return err
			}
		}
		closing, err := decoder.Token()
		if err != nil || closing != json.Delim(']') {
			return fmt.Errorf("unterminated JSON array")
		}
	default:
		return fmt.Errorf("unexpected JSON delimiter")
	}
	return nil
}

func validUUID(value string) bool {
	return uuidPattern.MatchString(value)
}

func validSHA256(value string) bool {
	return sha256Pattern.MatchString(value)
}

// DecodeBase64Chunk decodes one canonical GSP byte chunk.
func DecodeBase64Chunk(value string) ([]byte, error) {
	if len(value) > 21_848 {
		return nil, fmt.Errorf("base64 chunk exceeds encoded limit")
	}
	decoded, err := base64.StdEncoding.Strict().DecodeString(value)
	if err != nil || len(decoded) > 16_384 || base64.StdEncoding.EncodeToString(decoded) != value {
		return nil, fmt.Errorf("invalid canonical base64 chunk")
	}
	return decoded, nil
}

func validUTF8Length(value string, limit int) bool {
	return utf8.ValidString(value) && len(value) <= limit
}

func validGuestFilePath(value string) bool {
	return validGuestPath(value, false)
}

func validGuestDirectoryPath(value string) bool {
	return validGuestPath(value, true)
}

func validGuestPath(value string, allowWorkspaceRoot bool) bool {
	if !validUTF8Length(value, 1_024) || strings.ContainsAny(value, "\x00\\") {
		return false
	}
	if value == "/workspace" {
		return allowWorkspaceRoot
	}
	if !strings.HasPrefix(value, "/workspace/") {
		return false
	}
	for _, segment := range strings.Split(value[1:], "/") {
		if segment == "" || segment == "." || segment == ".." {
			return false
		}
	}
	return true
}
