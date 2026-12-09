package proc

import (
	"errors"
	"os"
	"path/filepath"
)

// Environment variables use the ROO_ prefix. For one release the BrowserOS-era
// BROWSEROS_ name is still read when the ROO_ name is not set, matching
// readEnv() in packages/shared/src/env/roo-env.ts.
const (
	EnvPrefix       = "ROO_"
	LegacyEnvPrefix = "BROWSEROS_"
)

// Getenv returns ROO_<name>, falling back to BROWSEROS_<name>. A ROO_ variable
// that is set wins even when it is empty, so it can clear a legacy value.
func Getenv(name string) string {
	if value, ok := os.LookupEnv(EnvPrefix + name); ok {
		return value
	}
	return os.Getenv(LegacyEnvPrefix + name)
}

// BrowserStateDirEnv is the variable the prebuilt browser reads for its own
// product state directory (BROWSER_STATE_DIR_ENV in
// packages/shared/src/constants/browser-interface.ts). It is browser interface,
// not a legacy alias, so dev runs set it alongside ROO_DIR.
const BrowserStateDirEnv = "BROWSEROS_DIR"

// State directories under the home folder. The BrowserOS-era names are only
// read as a fallback or moved to the current name; nothing new is created there.
const (
	DevStateDirName        = ".roo-dev"
	ProdStateDirName       = ".roo"
	LegacyDevStateDirName  = ".browseros-dev"
	LegacyProdStateDirName = ".browseros"
)

func legacyStateDirName(name string) string {
	switch name {
	case DevStateDirName:
		return LegacyDevStateDirName
	case ProdStateDirName:
		return LegacyProdStateDirName
	default:
		return ""
	}
}

func pathExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// ResolveStateDir returns home/name, or the BrowserOS-era directory when only
// that one exists. It never creates, moves or deletes anything.
func ResolveStateDir(home string, name string) string {
	current := filepath.Join(home, name)
	legacyName := legacyStateDirName(name)
	if legacyName == "" || pathExists(current) {
		return current
	}
	if legacy := filepath.Join(home, legacyName); pathExists(legacy) {
		return legacy
	}
	return current
}

// MigrateStateDir renames the BrowserOS-era directory to home/name once, when
// the old one exists and the new one does not. The rename stays on the same
// volume, so it is atomic. It reports whether a move happened.
func MigrateStateDir(home string, name string) (bool, error) {
	legacyName := legacyStateDirName(name)
	if legacyName == "" {
		return false, nil
	}
	current := filepath.Join(home, name)
	legacy := filepath.Join(home, legacyName)
	if pathExists(current) || !pathExists(legacy) {
		return false, nil
	}
	if err := os.Rename(legacy, current); err != nil {
		if errors.Is(err, os.ErrExist) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

// Temp profile prefixes for dev and test browser runs. Cleanup also matches the
// BrowserOS-era prefixes so profiles left by older checkouts are still found.
const (
	DevTempPrefix        = "roo-dev-"
	TestTempPrefix       = "roo-test-"
	LegacyDevTempPrefix  = "browseros-dev-"
	LegacyTestTempPrefix = "browseros-test-"

	// LegacySharedDevUserDataDir is the shared profile used before profiles
	// were scoped per worktree (see legacySharedProfiles in
	// apps/app/web-ext.config.ts).
	LegacySharedDevUserDataDir = "/tmp/browseros-dev"
)

// DevTempPrefixes lists every temp profile prefix cleanup should remove.
func DevTempPrefixes() []string {
	return []string{TestTempPrefix, DevTempPrefix, LegacyTestTempPrefix, LegacyDevTempPrefix}
}

// Browser executables that dev cleanup may stop: the Roo Navigator bundled in
// Roo.app, plus the BrowserOS app older setups launched.
var browserAppCommands = []string{
	"Browser.app/Contents/MacOS/Roo Navigator",
	"BrowserOS.app/Contents/MacOS/BrowserOS",
}
