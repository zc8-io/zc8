package internal

import (
	"context"
	"os"
	"os/exec"
	"syscall"
	"unsafe"
)

var (
	kernel32                 = syscall.NewLazyDLL("kernel32.dll")
	procGetTickCount64       = kernel32.NewProc("GetTickCount64")
	procGlobalMemoryStatusEx = kernel32.NewProc("GlobalMemoryStatusEx")
	procGetDiskFreeSpaceExW  = kernel32.NewProc("GetDiskFreeSpaceExW")
	procPostMessageW         = user32.NewProc("PostMessageW")
	procMouseEvent           = user32.NewProc("mouse_event")
)

func shellCommand(ctx context.Context, cmd string) *exec.Cmd {
	return exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", cmd)
}

// screenPower: monitors to power saving (SC_MONITORPOWER) and back (a 1-pixel mouse nudge, the
// one wake-up modern Windows honours).
func screenPower(on bool) error {
	if on {
		const mouseMove = 0x0001
		procMouseEvent.Call(mouseMove, 0, 1, 0, 0)
		procMouseEvent.Call(mouseMove, 0, ^uintptr(0), 0, 0) // -1
		return nil
	}
	const hwndBroadcast, wmSyscommand, scMonitorpower = 0xFFFF, 0x0112, 0xF170
	if r, _, err := procPostMessageW.Call(hwndBroadcast, wmSyscommand, scMonitorpower, 2); r == 0 {
		return err
	}
	return nil
}

type memoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys, AvailPhys uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

func hostFacts(f map[string]any) {
	if r, _, _ := procGetTickCount64.Call(); r != 0 {
		f["uptime_s"] = int(r / 1000)
	}
	var m memoryStatusEx
	m.Length = uint32(unsafe.Sizeof(m))
	if r, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&m))); r != 0 {
		f["mem_available_mb"] = int(m.AvailPhys >> 20)
	}
	drive := os.Getenv("SystemDrive") + `\`
	if p, err := syscall.UTF16PtrFromString(drive); err == nil {
		var free uint64
		if r, _, _ := procGetDiskFreeSpaceExW.Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&free)), 0, 0); r != 0 {
			f["disk_free_mb"] = int(free >> 20)
		}
	}
}
