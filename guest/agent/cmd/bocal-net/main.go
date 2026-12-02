// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Bocal contributors

//go:build linux

package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strconv"
)

const socketPath = "/tmp/bocal-net.sock"

type request struct {
	Method    string `json:"method"`
	URL       string `json:"url"`
	TimeoutMS int64  `json:"timeout_ms"`
}

type reply struct {
	OK          bool   `json:"ok"`
	Status      int    `json:"status"`
	ContentType string `json:"content_type"`
	BodyB64     string `json:"body_b64"`
	Code        string `json:"code"`
	Message     string `json:"message"`
}

func main() {
	if len(os.Args) < 3 || len(os.Args) > 4 {
		fmt.Fprintln(os.Stderr, "usage: bocal-net <GET|HEAD> <https-url> [timeout_ms]")
		os.Exit(64)
	}
	method := os.Args[1]
	if method != "GET" && method != "HEAD" {
		fmt.Fprintln(os.Stderr, "bocal-net: method must be GET or HEAD")
		os.Exit(64)
	}
	timeoutMS := int64(10_000)
	if len(os.Args) == 4 {
		parsed, err := strconv.ParseInt(os.Args[3], 10, 64)
		if err != nil || parsed < 1 || parsed > 30_000 {
			fmt.Fprintln(os.Stderr, "bocal-net: timeout_ms must be between 1 and 30000")
			os.Exit(64)
		}
		timeoutMS = parsed
	}
	if err := run(request{Method: method, URL: os.Args[2], TimeoutMS: timeoutMS}); err != nil {
		fmt.Fprintf(os.Stderr, "bocal-net: %v\n", err)
		os.Exit(1)
	}
}

func run(input request) error {
	connection, err := net.Dial("unix", socketPath)
	if err != nil {
		return fmt.Errorf("guest network bridge is unavailable: %w", err)
	}
	defer connection.Close()
	if err := json.NewEncoder(connection).Encode(input); err != nil {
		return err
	}
	var result reply
	if err := json.NewDecoder(connection).Decode(&result); err != nil {
		return err
	}
	if !result.OK {
		if result.Code == "" {
			result.Code = "INTERNAL"
		}
		return fmt.Errorf("%s: %s", result.Code, result.Message)
	}
	body, err := base64.StdEncoding.DecodeString(result.BodyB64)
	if err != nil {
		return fmt.Errorf("invalid bridge response body: %w", err)
	}
	if _, err := os.Stdout.Write(body); err != nil {
		return err
	}
	if result.Status < 200 || result.Status >= 300 {
		return fmt.Errorf("HTTP %d", result.Status)
	}
	return nil
}
