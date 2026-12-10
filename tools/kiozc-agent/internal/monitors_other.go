//go:build !linux && !darwin && !windows

package internal

import "context"

func detectNative(context.Context) []Monitor { return nil }
