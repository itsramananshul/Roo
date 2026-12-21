package browser

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"roo-dev/proc"
)

func TestBuildArgsUsesDevDockIcon(t *testing.T) {
	args := BuildArgs(ArgsConfig{
		Root:              "/repo/packages/roo-agent",
		Ports:             proc.Ports{CDP: 9005, Server: 9105, Extension: 9305},
		UserDataDir:       "/tmp/browseros-dev",
		LoadDevExtensions: true,
	})
	joined := strings.Join(args, "\n")
	if !strings.Contains(joined, "--browseros-dock-icon=dev") {
		t.Fatalf("missing dev dock icon arg in\n%s", joined)
	}
	for _, flag := range []string{
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-notifications",
		"--deny-permission-prompts",
	} {
		if !strings.Contains(joined, flag) {
			t.Fatalf("missing %s in\n%s", flag, joined)
		}
	}
}

func TestSeedQuietProfileBlocksNotifications(t *testing.T) {
	dir := t.TempDir()
	if err := SeedQuietProfile(dir); err != nil {
		t.Fatalf("seed quiet profile: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(dir, "Default", "Preferences"))
	if err != nil {
		t.Fatalf("read preferences: %v", err)
	}
	var prefs struct {
		Profile struct {
			DefaultContentSettingValues map[string]int `json:"default_content_setting_values"`
		} `json:"profile"`
	}
	if err := json.Unmarshal(data, &prefs); err != nil {
		t.Fatalf("parse preferences: %v", err)
	}
	if prefs.Profile.DefaultContentSettingValues["notifications"] != 2 {
		t.Fatalf("notifications not blocked: %s", data)
	}
}

func TestBuildArgsUsesProductFlag(t *testing.T) {
	args := buildArgs(ArgsConfig{
		Root:              "/repo/packages/roo-agent",
		Ports:             proc.Ports{CDP: 9005, Server: 9105, Extension: 9305},
		UserDataDir:       "/tmp/browseros-dev",
		LoadDevExtensions: true,
	}, "/opt/browser")
	joined := strings.Join(args, "\n")
	if args[0] != "/opt/browser" {
		t.Fatalf("got binary %q want /opt/browser", args[0])
	}
	if !strings.Contains(joined, "--browseros-product=browseros") {
		t.Fatalf("missing product arg in\n%s", joined)
	}
}

func TestBinaryPathDefaultsToRooBundle(t *testing.T) {
	t.Setenv("ROO_BINARY", "")
	t.Setenv("BROWSEROS_BINARY", "")
	if got := BinaryPath(); got != DefaultBrowserBinaryPath {
		t.Fatalf("expected default %s, got %s", DefaultBrowserBinaryPath, got)
	}
	if !strings.HasPrefix(DefaultBrowserBinaryPath, "/Applications/Roo.app/") {
		t.Fatalf("default should point inside Roo.app: %s", DefaultBrowserBinaryPath)
	}
}

func TestBinaryPathHonorsOverrides(t *testing.T) {
	t.Setenv("ROO_BINARY", "/opt/custom/chrome")
	if got := BinaryPath(); got != "/opt/custom/chrome" {
		t.Fatalf("expected ROO_BINARY, got %s", got)
	}
	t.Setenv("ROO_BINARY", "")
	t.Setenv("BROWSEROS_BINARY", "/opt/legacy/chrome")
	if got := BinaryPath(); got != DefaultBrowserBinaryPath {
		t.Fatalf("an empty ROO_BINARY wins over the legacy name, got %s", got)
	}
}
