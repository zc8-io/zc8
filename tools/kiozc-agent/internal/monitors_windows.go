package internal

import (
	"context"
	"syscall"
	"unsafe"
)

var (
	user32                  = syscall.NewLazyDLL("user32.dll")
	procEnumDisplayMonitors = user32.NewProc("EnumDisplayMonitors")
	procGetMonitorInfoW     = user32.NewProc("GetMonitorInfoW")
)

type winRect struct{ Left, Top, Right, Bottom int32 }

type monitorInfoEx struct {
	Size    uint32
	Monitor winRect
	Work    winRect
	Flags   uint32
	Device  [32]uint16
}

const monitorInfoPrimary = 1

// Windows: EnumDisplayMonitors. The agent isn't DPI-aware, so on a scaled display (125 %, 150 %)
// Windows reports scaled coordinates -- the same units Chrome/Edge place windows in.
func detectNative(_ context.Context) []Monitor {
	var ms []Monitor
	cb := syscall.NewCallback(func(h, _, _, _ uintptr) uintptr {
		var mi monitorInfoEx
		mi.Size = uint32(unsafe.Sizeof(mi))
		if r, _, _ := procGetMonitorInfoW.Call(h, uintptr(unsafe.Pointer(&mi))); r != 0 {
			ms = append(ms, Monitor{
				Name:    syscall.UTF16ToString(mi.Device[:]),
				X:       int(mi.Monitor.Left),
				Y:       int(mi.Monitor.Top),
				Width:   int(mi.Monitor.Right - mi.Monitor.Left),
				Height:  int(mi.Monitor.Bottom - mi.Monitor.Top),
				Primary: mi.Flags&monitorInfoPrimary != 0,
			})
		}
		return 1
	})
	procEnumDisplayMonitors.Call(0, 0, cb, 0)
	return ms
}
