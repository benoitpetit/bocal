package gsp

import (
	"encoding/binary"
	"errors"
	"io"
)

const MaxPayloadBytes = 65_536

var (
	ErrInvalidFrameLength = errors.New("gsp frame length must be greater than zero")
	ErrFrameTooLarge      = errors.New("gsp frame exceeds the maximum payload size")
	ErrInvalidMessage     = errors.New("invalid gsp message")
)

// ReadFrame reads one length-prefixed GSP payload. The declared length is
// checked before allocating its body; io.ReadFull handles fragmented input
// and leaves subsequent frames available to the next call.
func ReadFrame(reader io.Reader) ([]byte, error) {
	var prefix [4]byte
	if _, err := io.ReadFull(reader, prefix[:]); err != nil {
		return nil, err
	}

	length := binary.BigEndian.Uint32(prefix[:])
	if length == 0 {
		return nil, ErrInvalidFrameLength
	}
	if length > MaxPayloadBytes {
		return nil, ErrFrameTooLarge
	}

	payload := make([]byte, int(length))
	if _, err := io.ReadFull(reader, payload); err != nil {
		return nil, err
	}
	return payload, nil
}

// WriteFrame writes a single GSP payload, retrying short writes and rejecting
// invalid lengths before emitting any bytes.
func WriteFrame(writer io.Writer, payload []byte) error {
	if len(payload) == 0 {
		return ErrInvalidFrameLength
	}
	if len(payload) > MaxPayloadBytes {
		return ErrFrameTooLarge
	}

	var prefix [4]byte
	binary.BigEndian.PutUint32(prefix[:], uint32(len(payload)))
	if err := writeAll(writer, prefix[:]); err != nil {
		return err
	}
	return writeAll(writer, payload)
}

func writeAll(writer io.Writer, data []byte) error {
	for len(data) > 0 {
		written, err := writer.Write(data)
		if written < 0 || written > len(data) {
			return io.ErrShortWrite
		}
		data = data[written:]
		if err != nil {
			return err
		}
		if written == 0 {
			return io.ErrShortWrite
		}
	}
	return nil
}
