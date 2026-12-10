package obs

import (
	"errors"

	"github.com/nats-io/nats.go"
)

// WatchNATS: readiness fails while the connection is down, and the connection's state and
// traffic become metrics (zc8_nats_connected, zc8_nats_reconnects_total, in/out messages).
func WatchNATS(nc *nats.Conn) {
	Ready("nats", func() error {
		if nc.IsConnected() {
			return nil
		}
		return errors.New(nc.Status().String())
	})
	GaugeFunc("zc8_nats_connected", "1 while the NATS connection is up.", func() float64 {
		if nc.IsConnected() {
			return 1
		}
		return 0
	})
	GaugeFunc("zc8_nats_reconnects_total", "NATS reconnections since start.", func() float64 { return float64(nc.Stats().Reconnects) })
	GaugeFunc("zc8_nats_in_msgs_total", "Messages received on the NATS connection.", func() float64 { return float64(nc.Stats().InMsgs) })
	GaugeFunc("zc8_nats_out_msgs_total", "Messages published on the NATS connection.", func() float64 { return float64(nc.Stats().OutMsgs) })
}
