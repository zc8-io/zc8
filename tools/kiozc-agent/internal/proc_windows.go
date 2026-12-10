package internal

import (
	"log"
	"os"
	"os/exec"
	"syscall"
)

const createNoWindow = 0x08000000

// hideConsole: the agent is a GUI-subsystem binary (no console window); its child processes
// (PowerShell, schtasks) mustn't open one either. The browser shows its own windows regardless.
func hideConsole(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
}

var procAttachConsole = syscall.NewLazyDLL("kernel32.dll").NewProc("AttachConsole")

// AttachParentConsole: `kiozc-agent install` typed in a terminal prints there, although the binary
// is built without a console of its own (-H=windowsgui).
func AttachParentConsole() {
	if r, _, _ := procAttachConsole.Call(uintptr(^uint32(0))); r == 0 {
		return
	}
	if f, err := os.OpenFile("CONOUT$", os.O_RDWR, 0); err == nil {
		os.Stdout, os.Stderr = f, f
		log.SetOutput(f)
	}
}
