//go:build !linux

package internal

// findSession: macOS and Windows start the agent inside the user's session already.
func findSession() {}
