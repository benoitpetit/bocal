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
