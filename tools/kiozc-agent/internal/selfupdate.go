package internal

import (
	"log"
	"os"
	"path/filepath"

	agentpkg "github.com/zc8-io/zc8/packages/go-agent"
	update "github.com/zc8-io/zc8/packages/go-update"
)

// NewUpdater: signed self-update (D97) for the installed copy, or nil when it can't run -- no release keys
// (built in or the setting release_keys), or this process isn't the installed binary (a download run by hand
// updates with `install`). Channel: the setting channel (stable or beta).
func NewUpdater(stateDir, api string) *agentpkg.Updater {
	raw := Setting("release_keys")
	if raw == "" {
		raw = ReleaseKeys
	}
	keys, err := update.ParseKeys(raw)
	if err != nil || len(keys) == 0 {
		if err != nil {
			log.Printf("[update] release keys: %v", err)
		}
		log.Printf("[update] no release keys: self-update off")
		return nil
	}
	exe, err := os.Executable()
	if err == nil {
		exe, err = filepath.EvalSymlinks(exe)
	}
	installed, ierr := filepath.EvalSymlinks(InstalledBinary())
	if err != nil || ierr != nil || exe != installed {
		log.Printf("[update] not running the installed copy (%s): self-update off", InstalledBinary())
		return nil
	}
	return &agentpkg.Updater{
		Agent: "kiozc-agent", Version: Version, Binary: installed, StateDir: stateDir, API: api,
		Channel: Setting("channel"), Keys: keys, Logf: func(f string, a ...any) { log.Printf("[update] "+f, a...) },
	}
}
