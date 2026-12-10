//go:build !linux && !darwin && !windows

package internal

import "errors"

var errUnsupported = errors.New("install isn't supported on this OS: run `kiozc-agent run` from its startup scripts")

func installService(string, []string, string) error { return errUnsupported }
func stopService() error                            { return errUnsupported }
func uninstallService() error                       { return errUnsupported }
func ServiceStatus() string                         { return "unsupported OS" }
