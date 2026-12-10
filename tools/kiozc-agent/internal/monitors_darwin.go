package internal

import (
	"context"
	"os/exec"
)

// macOS: NSScreen through JavaScript for Automation (no cgo, nothing to install). AppKit's origin
// is the primary screen's bottom-left with y up; Chrome wants top-left with y down.
const monitorsScript = `ObjC.import('AppKit');
var s = $.NSScreen.screens, out = [], ph = s.objectAtIndex(0).frame.size.height;
for (var i = 0; i < s.count; i++) {
  var sc = s.objectAtIndex(i), f = sc.frame;
  out.push({name: sc.localizedName ? ObjC.unwrap(sc.localizedName) : 'display-' + (i + 1),
    x: f.origin.x, y: ph - (f.origin.y + f.size.height), width: f.size.width, height: f.size.height, primary: i === 0});
}
JSON.stringify(out);`

func detectNative(ctx context.Context) []Monitor {
	out, err := exec.CommandContext(ctx, "osascript", "-l", "JavaScript", "-e", monitorsScript).Output()
	if err != nil {
		return nil
	}
	return ParseScreens(out)
}
