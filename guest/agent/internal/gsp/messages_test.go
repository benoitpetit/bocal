package gsp

import (
	"errors"
	"testing"
)

func TestDecodeRequestAcceptsStrictGSPV02HelloAndShutdown(t *testing.T) {
	const id = "4ca62f59-6f09-4919-9c51-299068a2b314"
	const digest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	valid := []byte(`{"v":2,"type":"request","id":"` + id + `","op":"hello","payload":{"host_challenge":"` + id + `","guest_protocol":"GSP/0.2","image_id":"bocal-unkernel-aarch64-v1","image_digest":"` + digest + `"}}`)
	request, err := DecodeRequest(valid)
	if err != nil || request.V != 2 || request.Op != OpHello {
		t.Fatalf("DecodeRequest(v2 hello) = %#v, %v", request, err)
	}
	if _, ok := request.Payload.(HelloPayload); !ok {
		t.Fatalf("v2 hello payload type = %T", request.Payload)
	}

	shutdown := []byte(`{"v":2,"type":"request","id":"` + id + `","op":"runtime.shutdown","payload":{}}`)
	request, err = DecodeRequest(shutdown)
	if err != nil || request.Op != OpRuntimeShutdown {
		t.Fatalf("DecodeRequest(v2 shutdown) = %#v, %v", request, err)
	}
}

func TestDecodeRequestAcceptsOptionalRootOnExecStart(t *testing.T) {
	const id = "4ca62f59-6f09-4919-9c51-299068a2b314"
	const jobID = "0ec63b83-9b29-4f2b-8dd7-7b4e0ed4b4aa"
	withRoot := []byte(`{"v":2,"type":"request","id":"` + id + `","op":"exec.start","payload":{"job_id":"` + jobID + `","command":"id -u","cwd":"/workspace","env":{},"timeout_ms":10000,"max_output_bytes":65536,"root":true}}`)
	request, err := DecodeRequest(withRoot)
	if err != nil {
		t.Fatalf("DecodeRequest(exec.start root) error = %v", err)
	}
	payload, ok := request.Payload.(ExecStartPayload)
	if !ok || !payload.Root {
		t.Fatalf("exec.start payload = %#v; want Root=true", request.Payload)
	}

	withoutRoot := []byte(`{"v":2,"type":"request","id":"` + id + `","op":"exec.start","payload":{"job_id":"` + jobID + `","command":"id -u","cwd":"/workspace","env":{},"timeout_ms":10000,"max_output_bytes":65536}}`)
	request, err = DecodeRequest(withoutRoot)
	if err != nil {
		t.Fatalf("DecodeRequest(exec.start default) error = %v", err)
	}
	payload, ok = request.Payload.(ExecStartPayload)
	if !ok || payload.Root {
		t.Fatalf("exec.start payload = %#v; want Root=false", request.Payload)
	}
}

func TestDecodeNetResponseValidatesBoundedGuestNetworkPayload(t *testing.T) {
	const id = "4ca62f59-6f09-4919-9c51-299068a2b314"
	valid := []byte(`{"v":2,"type":"response","id":"` + id + `","ok":true,"payload":{"status":200,"content_type":"text/plain","body_b64":"aGk="}}`)
	response, err := DecodeNetResponse(valid)
	if err != nil || !response.OK || response.Payload.Status != 200 || response.Payload.BodyB64 != "aGk=" {
		t.Fatalf("DecodeNetResponse(valid) = %#v, %v", response, err)
	}
	invalid := [][]byte{
		[]byte(`{"v":1,"type":"response","id":"` + id + `","ok":true,"payload":{"status":200,"content_type":"text/plain","body_b64":"aGk="}}`),
		[]byte(`{"v":2,"type":"response","id":"` + id + `","ok":true,"payload":{"status":99,"content_type":"text/plain","body_b64":"aGk="}}`),
		[]byte(`{"v":2,"type":"response","id":"` + id + `","ok":false,"error":{"code":"PATH_DENIED"}}`),
	}
	for _, input := range invalid {
		if _, err := DecodeNetResponse(input); !errors.Is(err, ErrInvalidMessage) {
			t.Errorf("DecodeNetResponse(%s) error = %v; want ErrInvalidMessage", input, err)
		}
	}
}

func TestDecodeRequestRejectsCrossVersionAndUnknownShutdownFields(t *testing.T) {
	const id = "4ca62f59-6f09-4919-9c51-299068a2b314"
	inputs := [][]byte{
		[]byte(`{"v":2,"type":"request","id":"` + id + `","op":"hello","payload":{"host_challenge":"` + id + `","guest_protocol":"GSP/0.1","image_id":"bocal-unkernel-aarch64-v1","image_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}`),
		[]byte(`{"v":2,"type":"request","id":"` + id + `","op":"hello","payload":{"host_challenge":"` + id + `","guest_protocol":"GSP/0.2","image_id":"bocal-unkernel-aarch64-v1","image_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","extra":true}}`),
		[]byte(`{"v":2,"type":"request","id":"` + id + `","op":"hello","payload":{"host_challenge":"` + id + `","guest_protocol":"GSP/0.2","image_id":"bocal-unkernel-aarch64-v1","image_digest":"bad"}}`),
		[]byte(`{"v":1,"type":"request","id":"` + id + `","op":"runtime.shutdown","payload":{}}`),
		[]byte(`{"v":2,"type":"request","id":"` + id + `","op":"runtime.shutdown","payload":{"force":true}}`),
	}
	for _, input := range inputs {
		if _, err := DecodeRequest(input); !errors.Is(err, ErrInvalidMessage) {
			t.Errorf("DecodeRequest(%s) error = %v; want %v", input, err, ErrInvalidMessage)
		}
	}
}
