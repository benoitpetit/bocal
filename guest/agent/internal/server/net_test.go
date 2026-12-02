// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Bocal contributors

//go:build linux

package server

import (
	"strings"
	"testing"
)

func TestNetBridgeRejectsInvalidRequestsBeforeSending(t *testing.T) {
	bridge := newNetBridge(&Server{})
	for _, input := range []netClientRequest{
		{Method: "POST", URL: "https://example.com"},
		{Method: "GET", URL: "http://example.com"},
		{Method: "GET", URL: "https://example.com", TimeoutMS: 31_000},
	} {
		reply := bridge.request(input)
		if reply.OK || reply.Code != "INVALID_ARGUMENT" {
			t.Fatalf("request(%#v) = %#v; want INVALID_ARGUMENT", input, reply)
		}
	}
}

func TestNetRequestIDIsVersionFourUUID(t *testing.T) {
	id, err := newRequestID()
	if err != nil {
		t.Fatal(err)
	}
	if len(id) != 36 || strings.Count(id, "-") != 4 || id[14] != '4' {
		t.Fatalf("newRequestID() = %q; want v4 UUID", id)
	}
}
