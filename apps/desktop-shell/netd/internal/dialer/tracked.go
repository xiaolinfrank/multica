package dialer

import (
	"net"
	"sync"
	"sync/atomic"
	"time"
)

// RouteKind identifies whether a tracked connection uses LAN or the userspace tunnel.
type RouteKind uint8

const (
	RouteLAN RouteKind = iota + 1
	RouteTunnel
)

type closeWriter interface {
	CloseWrite() error
}

type closeReader interface {
	CloseRead() error
}

// TrackedTunnel wraps a net.Conn and records the last read/write activity atomically.
// The underlying net.Conn is stored as an unexported field rather than embedded so
// io.Copy cannot bypass Read/Write via io.ReaderFrom or io.WriterTo optimizations.
type TrackedTunnel struct {
	conn                 net.Conn
	route                RouteKind
	now                  func() time.Time
	lastActivityUnixNano atomic.Int64
	closeOnce            sync.Once
	onClose              func()
}

// NewTrackedTunnel wraps conn with activity tracking and an idempotent close callback.
func NewTrackedTunnel(conn net.Conn, route RouteKind, nowFn func() time.Time, onClose func()) *TrackedTunnel {
	if nowFn == nil {
		nowFn = time.Now
	}
	t := &TrackedTunnel{
		conn:    conn,
		route:   route,
		now:     nowFn,
		onClose: onClose,
	}
	t.lastActivityUnixNano.Store(nowFn().UnixNano())
	return t
}

// Route returns whether this connection uses LAN or the userspace tunnel.
func (t *TrackedTunnel) Route() RouteKind {
	return t.route
}

// LastActivityUnixNano returns the UnixNano timestamp of the most recent Read or Write.
func (t *TrackedTunnel) LastActivityUnixNano() int64 {
	return t.lastActivityUnixNano.Load()
}

// IdleDuration returns how long the connection has had no read/write activity relative to now.
func (t *TrackedTunnel) IdleDuration(now time.Time) time.Duration {
	last := t.lastActivityUnixNano.Load()
	return now.Sub(time.Unix(0, last))
}

func (t *TrackedTunnel) Read(p []byte) (int, error) {
	n, err := t.conn.Read(p)
	if n > 0 {
		t.lastActivityUnixNano.Store(t.now().UnixNano())
	}
	return n, err
}

func (t *TrackedTunnel) Write(p []byte) (int, error) {
	n, err := t.conn.Write(p)
	if n > 0 {
		t.lastActivityUnixNano.Store(t.now().UnixNano())
	}
	return n, err
}

func (t *TrackedTunnel) Close() error {
	var err error
	t.closeOnce.Do(func() {
		err = t.conn.Close()
		if t.onClose != nil {
			t.onClose()
		}
	})
	return err
}

func (t *TrackedTunnel) LocalAddr() net.Addr                { return t.conn.LocalAddr() }
func (t *TrackedTunnel) RemoteAddr() net.Addr               { return t.conn.RemoteAddr() }
func (t *TrackedTunnel) SetDeadline(dl time.Time) error     { return t.conn.SetDeadline(dl) }
func (t *TrackedTunnel) SetReadDeadline(dl time.Time) error { return t.conn.SetReadDeadline(dl) }
func (t *TrackedTunnel) SetWriteDeadline(dl time.Time) error {
	return t.conn.SetWriteDeadline(dl)
}

// CloseWrite half-closes the write side if supported by the underlying connection.
func (t *TrackedTunnel) CloseWrite() error {
	if cw, ok := t.conn.(closeWriter); ok {
		return cw.CloseWrite()
	}
	return nil
}

// CloseRead half-closes the read side if supported by the underlying connection.
func (t *TrackedTunnel) CloseRead() error {
	if cr, ok := t.conn.(closeReader); ok {
		return cr.CloseRead()
	}
	return nil
}
