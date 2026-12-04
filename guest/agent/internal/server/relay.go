//go:build linux

package server

import (
	"context"
	"encoding/base64"
	"fmt"
	"net"
	"sync"
	"time"

	"bocal/guest/agent/internal/gsp"
)

const (
	portRelayChunkBytes = 16_384
	portRelayDialWait   = 2 * time.Second
)

type portRelay struct {
	mu     sync.Mutex
	id     string
	conn   net.Conn
	cancel context.CancelFunc
	seq    uint32
}

type portRelaySet struct {
	mu     sync.Mutex
	relays map[string]*portRelay
	closed bool
}

func newPortRelaySet() *portRelaySet {
	return &portRelaySet{relays: make(map[string]*portRelay)}
}

// publish dials guest loopback only and starts pumping TCP bytes into GSP
// chunk events. The guest still has no network stack: this is a host-mediated
// relay over the existing control stream.
func (set *portRelaySet) publish(id string, port uint32, s *Server) error {
	if port < 1024 || port > 65_535 {
		return fmt.Errorf("guest port must be between 1024 and 65535")
	}
	ctx, cancel := context.WithCancel(context.Background())
	conn, err := (&net.Dialer{Timeout: portRelayDialWait}).DialContext(ctx, "tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		cancel()
		return err
	}
	relay := &portRelay{id: id, conn: conn, cancel: cancel}
	set.mu.Lock()
	if set.closed {
		set.mu.Unlock()
		cancel()
		_ = conn.Close()
		return fmt.Errorf("guest relays are closed")
	}
	set.relays[id] = relay
	set.mu.Unlock()

	go func() {
		defer func() {
			_ = conn.Close()
			set.remove(id)
		}()
		buffer := make([]byte, portRelayChunkBytes)
		for {
			n, readErr := conn.Read(buffer)
			if n > 0 {
				relay.mu.Lock()
				sequence := relay.seq
				relay.seq++
				relay.mu.Unlock()
				chunk := base64.StdEncoding.EncodeToString(buffer[:n])
				if sendErr := s.send(event{
					V: s.protocolNumber(), Type: "event", ID: relay.id, Op: string(gsp.OpPortData),
					Payload: gsp.PortDataPayload{RelayID: relay.id, Seq: sequence, DataB64: chunk},
				}); sendErr != nil {
					return
				}
			}
			if readErr != nil {
				return
			}
		}
	}()
	return nil
}

func (set *portRelaySet) write(payload gsp.PortDataPayload) error {
	decoded, err := base64.StdEncoding.Strict().DecodeString(payload.DataB64)
	if err != nil || len(decoded) > portRelayChunkBytes {
		return fmt.Errorf("invalid port.write payload")
	}
	set.mu.Lock()
	relay := set.relays[payload.RelayID]
	set.mu.Unlock()
	if relay == nil {
		return fmt.Errorf("unknown relay")
	}
	_, err = relay.conn.Write(decoded)
	return err
}

func (set *portRelaySet) remove(id string) {
	set.mu.Lock()
	delete(set.relays, id)
	set.mu.Unlock()
}

func (set *portRelaySet) closeAll() {
	set.mu.Lock()
	set.closed = true
	relays := make([]*portRelay, 0, len(set.relays))
	for _, relay := range set.relays {
		relays = append(relays, relay)
	}
	set.relays = make(map[string]*portRelay)
	set.mu.Unlock()
	for _, relay := range relays {
		relay.cancel()
		_ = relay.conn.Close()
	}
}

