package gsp

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"reflect"
	"testing"
)

func TestDecodeBase64ChunkEnforcesCanonicalEncodingAndDecodedLimit(t *testing.T) {
	want := bytes.Repeat([]byte{0xff}, 16_384)
	got, err := DecodeBase64Chunk(base64.StdEncoding.EncodeToString(want))
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("DecodeBase64Chunk(valid max chunk) returned %d bytes, %v", len(got), err)
	}
	for _, invalid := range []string{"YQ===", "YR==", string(bytes.Repeat([]byte{'A'}, 21_849))} {
		if _, err := DecodeBase64Chunk(invalid); err == nil {
			t.Errorf("DecodeBase64Chunk(%q...) unexpectedly succeeded", invalid[:min(len(invalid), 16)])
		}
	}
}

func testFrame(payload []byte) []byte {
	frame := make([]byte, 4+len(payload))
	binary.BigEndian.PutUint32(frame[:4], uint32(len(payload)))
	copy(frame[4:], payload)
	return frame
}

type fragmentedReader struct {
	reader io.Reader
	limit  int
}

func (r fragmentedReader) Read(buffer []byte) (int, error) {
	if len(buffer) > r.limit {
		buffer = buffer[:r.limit]
	}
	return r.reader.Read(buffer)
}

type shortWriter struct {
	bytes.Buffer
	limit int
}

func (w *shortWriter) Write(data []byte) (int, error) {
	if len(data) > w.limit {
		data = data[:w.limit]
	}
	return w.Buffer.Write(data)
}

func TestReadFrameHandlesFragmentedAndConcatenatedFrames(t *testing.T) {
	input := append(testFrame([]byte("first")), testFrame([]byte("second"))...)
	reader := fragmentedReader{reader: bytes.NewReader(input), limit: 2}

	first, err := ReadFrame(reader)
	if err != nil {
		t.Fatalf("ReadFrame(first): %v", err)
	}
	second, err := ReadFrame(reader)
	if err != nil {
		t.Fatalf("ReadFrame(second): %v", err)
	}
	if string(first) != "first" || string(second) != "second" {
		t.Fatalf("unexpected frames %q and %q", first, second)
	}
}

func TestReadFrameAcceptsMaximumPayload(t *testing.T) {
	payload := bytes.Repeat([]byte{'x'}, MaxPayloadBytes)
	actual, err := ReadFrame(bytes.NewReader(testFrame(payload)))
	if err != nil {
		t.Fatalf("ReadFrame(max payload): %v", err)
	}
	if !bytes.Equal(actual, payload) {
		t.Fatalf("ReadFrame() returned %d bytes; want %d", len(actual), len(payload))
	}
}

func TestReadFrameRejectsInvalidLengthsAndTruncation(t *testing.T) {
	tests := []struct {
		name  string
		input []byte
		want  error
	}{
		{name: "zero length", input: testFrame(nil), want: ErrInvalidFrameLength},
		{
			name: "oversized length",
			input: func() []byte {
				input := make([]byte, 4)
				binary.BigEndian.PutUint32(input, MaxPayloadBytes+1)
				return input
			}(),
			want: ErrFrameTooLarge,
		},
		{name: "truncated header", input: []byte{0, 0}, want: io.ErrUnexpectedEOF},
		{name: "truncated body", input: []byte{0, 0, 0, 3, 'a'}, want: io.ErrUnexpectedEOF},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := ReadFrame(bytes.NewReader(test.input))
			if !errors.Is(err, test.want) {
				t.Fatalf("ReadFrame() error = %v; want errors.Is(_, %v)", err, test.want)
			}
		})
	}
}

func TestWriteFrameHandlesShortWritesAndRejectsInvalidPayload(t *testing.T) {
	payload := []byte("{}")
	writer := &shortWriter{limit: 1}
	if err := WriteFrame(writer, payload); err != nil {
		t.Fatalf("WriteFrame(): %v", err)
	}
	if !bytes.Equal(writer.Bytes(), testFrame(payload)) {
		t.Fatalf("WriteFrame() = %v; want %v", writer.Bytes(), testFrame(payload))
	}

	if err := WriteFrame(io.Discard, nil); !errors.Is(err, ErrInvalidFrameLength) {
		t.Fatalf("WriteFrame(empty) error = %v; want %v", err, ErrInvalidFrameLength)
	}
	if err := WriteFrame(io.Discard, make([]byte, MaxPayloadBytes+1)); !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("WriteFrame(oversized) error = %v; want %v", err, ErrFrameTooLarge)
	}
}

func TestDecodeRequestRejectsMalformedUTF8AndJSON(t *testing.T) {
	for _, input := range [][]byte{{0xff}, []byte(`{"v":`)} {
		if _, err := DecodeRequest(input); !errors.Is(err, ErrInvalidMessage) {
			t.Fatalf("DecodeRequest(%q) error = %v; want %v", input, err, ErrInvalidMessage)
		}
	}
}

func TestDecodeRequestValidatesOperationAndStrictPayloadFields(t *testing.T) {
	const id = "c5b58e90-4c93-4a86-aac2-3639a20143d1"
	valid := []byte(`{"v":2,"type":"request","id":"` + id + `","op":"ping","payload":{}}`)
	request, err := DecodeRequest(valid)
	if err != nil {
		t.Fatalf("DecodeRequest(valid ping): %v", err)
	}
	if request.ID != id || request.Op != OpPing || !reflect.DeepEqual(request.Payload, EmptyPayload{}) {
		t.Fatalf("unexpected decoded request: %#v", request)
	}

	unknownOperation := []byte(`{"v":2,"type":"request","id":"` + id + `","op":"shell.exec","payload":{}}`)
	if _, err := DecodeRequest(unknownOperation); !errors.Is(err, ErrInvalidMessage) {
		t.Fatalf("unknown operation error = %v; want %v", err, ErrInvalidMessage)
	}
	unknownField := []byte(`{"v":2,"type":"request","id":"` + id + `","op":"ping","payload":{"command":"echo host"}}`)
	if _, err := DecodeRequest(unknownField); !errors.Is(err, ErrInvalidMessage) {
		t.Fatalf("unknown payload field error = %v; want %v", err, ErrInvalidMessage)
	}
	duplicateField := []byte(`{"v":2,"type":"request","id":"` + id + `","id":"` + id + `","op":"ping","payload":{}}`)
	if _, err := DecodeRequest(duplicateField); !errors.Is(err, ErrInvalidMessage) {
		t.Fatalf("duplicate field error = %v; want %v", err, ErrInvalidMessage)
	}
	trailingValue := append(append([]byte(nil), valid...), []byte(` {}`)...)
	if _, err := DecodeRequest(trailingValue); !errors.Is(err, ErrInvalidMessage) {
		t.Fatalf("trailing JSON error = %v; want %v", err, ErrInvalidMessage)
	}
}

func TestDecodeRequestKeepsUnicodeInTypedOperationPayload(t *testing.T) {
	const id = "c5b58e90-4c93-4a86-aac2-3639a20143d1"
	const jobID = "c5b58e90-4c93-4a86-aac2-3639a20143d2"
	input := []byte(`{"v":2,"type":"request","id":"` + id + `","op":"exec.start","payload":{"job_id":"` + jobID + `","command":"printf héllo","cwd":"/workspace","env":{},"timeout_ms":10000,"max_output_bytes":65536}}`)
	request, err := DecodeRequest(input)
	if err != nil {
		t.Fatalf("DecodeRequest(unicode): %v", err)
	}
	payload, ok := request.Payload.(ExecStartPayload)
	if !ok || payload.Command != "printf héllo" {
		t.Fatalf("unexpected typed unicode payload: %#v", request.Payload)
	}
}

func TestDecodeRequestRequiresSchemaFieldsThatCanDefaultToZero(t *testing.T) {
	const id = "c5b58e90-4c93-4a86-aac2-3639a20143d1"
	const transferID = "c5b58e90-4c93-4a86-aac2-3639a20143d2"
	digest := bytes.Repeat([]byte{'0'}, 64)
	tests := []string{
		`{"v":2,"type":"request","id":"` + id + `","op":"fs.write.begin","payload":{"transfer_id":"` + transferID + `","path":"/workspace/a","size_bytes":0,"sha256":"` + string(digest) + `"}}`,
		`{"v":2,"type":"request","id":"` + id + `","op":"fs.write.chunk","payload":{"transfer_id":"` + transferID + `","data_b64":""}}`,
	}
	for _, input := range tests {
		if _, err := DecodeRequest([]byte(input)); !errors.Is(err, ErrInvalidMessage) {
			t.Fatalf("DecodeRequest(missing required field) error = %v; want %v", err, ErrInvalidMessage)
		}
	}
}

func TestDecodeRequestRejectsReservedEnvironmentAndUnsafePaths(t *testing.T) {
	const id = "c5b58e90-4c93-4a86-aac2-3639a20143d1"
	const jobID = "c5b58e90-4c93-4a86-aac2-3639a20143d2"
	tests := []string{
		`{"v":2,"type":"request","id":"` + id + `","op":"exec.start","payload":{"job_id":"` + jobID + `","command":"true","cwd":"/workspace/../tmp","env":{},"timeout_ms":10000,"max_output_bytes":65536}}`,
		`{"v":2,"type":"request","id":"` + id + `","op":"exec.start","payload":{"job_id":"` + jobID + `","command":"true\u0000false","cwd":"/workspace","env":{},"timeout_ms":10000,"max_output_bytes":65536}}`,
		`{"v":2,"type":"request","id":"` + id + `","op":"exec.start","payload":{"job_id":"` + jobID + `","command":"true","cwd":"/workspace","env":{"PATH":"/bin"},"timeout_ms":10000,"max_output_bytes":65536}}`,
		`{"v":2,"type":"request","id":"` + id + `","op":"fs.read","payload":{"path":"/workspace/../etc/passwd","max_bytes":1024}}`,
	}
	for _, input := range tests {
		if _, err := DecodeRequest([]byte(input)); !errors.Is(err, ErrInvalidMessage) {
			t.Fatalf("DecodeRequest(unsafe path/env) error = %v; want %v", err, ErrInvalidMessage)
		}
	}
	for _, name := range []string{
		"SHELL", "TMPDIR", "PWD", "OLDPWD", "BASHOPTS", "SHELLOPTS", "BASH_XTRACEFD", "CDPATH",
		"GLOBIGNORE", "PROMPT_COMMAND", "LD_AUDIT", "LD_DEBUG", "LD_BIND_NOW", "LD_ORIGIN_PATH",
		"GCONV_PATH", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONHOME", "LANG", "LC_ALL",
		"LC_CTYPE", "LC_MESSAGES", "TZ",
	} {
		input := fmt.Sprintf(`{"v":2,"type":"request","id":%q,"op":"exec.start","payload":{"job_id":%q,"command":"true","cwd":"/workspace","env":{%q:"unsafe"},"timeout_ms":10000,"max_output_bytes":65536}}`, id, jobID, name)
		if _, err := DecodeRequest([]byte(input)); !errors.Is(err, ErrInvalidMessage) {
			t.Errorf("DecodeRequest(reserved %s) error = %v; want %v", name, err, ErrInvalidMessage)
		}
	}
}

func TestDecodeRequestCoversEverySupportedOperation(t *testing.T) {
	const id = "c5b58e90-4c93-4a86-aac2-3639a20143d1"
	const childID = "c5b58e90-4c93-4a86-aac2-3639a20143d2"
	tests := []struct {
		operation string
		payload   string
		wantType  string
	}{
		{"hello", `{"host_challenge":"` + childID + `","guest_protocol":"GSP/0.2","image_id":"bocal-unkernel-aarch64-v1","image_digest":"` + string(bytes.Repeat([]byte{'0'}, 64)) + `"}`, "gsp.HelloPayload"},
		{"ping", `{}`, "gsp.EmptyPayload"},
		{"exec.start", `{"job_id":"` + childID + `","command":"true","cwd":"/workspace","env":{},"timeout_ms":1,"max_output_bytes":1}`, "gsp.ExecStartPayload"},
		{"exec.cancel", `{"job_id":"` + childID + `"}`, "gsp.ExecCancelPayload"},
		{"fs.read", `{"path":"/workspace/file","max_bytes":1}`, "gsp.FSReadPayload"},
		{"fs.write.begin", `{"transfer_id":"` + childID + `","path":"/workspace/file","overwrite":false,"size_bytes":0,"sha256":"` + string(bytes.Repeat([]byte{'0'}, 64)) + `"}`, "gsp.FSWriteBeginPayload"},
		{"fs.write.chunk", `{"transfer_id":"` + childID + `","seq":0,"data_b64":"AA=="}`, "gsp.FSWriteChunkPayload"},
		{"fs.write.commit", `{"transfer_id":"` + childID + `"}`, "gsp.TransferPayload"},
		{"fs.write.abort", `{"transfer_id":"` + childID + `"}`, "gsp.TransferPayload"},
		{"fs.list", `{"path":"/workspace","max_entries":1}`, "gsp.FSListPayload"},
	}
	for _, test := range tests {
		t.Run(test.operation, func(t *testing.T) {
			input := []byte(fmt.Sprintf(`{"v":2,"type":"request","id":%q,"op":%q,"payload":%s}`, id, test.operation, test.payload))
			request, err := DecodeRequest(input)
			if err != nil {
				t.Fatalf("DecodeRequest(): %v", err)
			}
			if actual := fmt.Sprintf("%T", request.Payload); actual != test.wantType {
				t.Fatalf("payload type = %s; want %s", actual, test.wantType)
			}
		})
	}
}

func FuzzDecodeRequest(f *testing.F) {
	f.Add([]byte(`{"v":2,"type":"request","id":"c5b58e90-4c93-4a86-aac2-3639a20143d1","op":"ping","payload":{}}`))
	f.Add([]byte{0xff, 0, 1})
	f.Add([]byte(`{"v":2,"type":"request","id":"c5b58e90-4c93-4a86-aac2-3639a20143d1","op":"fs.write.chunk","payload":{"transfer_id":"c5b58e90-4c93-4a86-aac2-3639a20143d2","seq":0,"data_b64":"/w=="}}`))
	f.Fuzz(func(t *testing.T, payload []byte) {
		_, _ = DecodeRequest(payload)
	})
}

func FuzzReadFrame(f *testing.F) {
	f.Add(testFrame([]byte("gsp")))
	f.Add([]byte{0xff, 0xff, 0xff, 0xff})
	f.Fuzz(func(t *testing.T, input []byte) {
		_, _ = ReadFrame(bytes.NewReader(input))
	})
}
