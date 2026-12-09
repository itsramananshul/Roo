package cmd

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"roo-dev/proc"
)

func TestWatchModeLabelsManualBuilds(t *testing.T) {
	oldManual := watchManual
	t.Cleanup(func() { watchManual = oldManual })

	watchManual = false
	if got := watchMode(); got != "watch" {
		t.Fatalf("watch mode = %q, want watch", got)
	}
	watchManual = true
	if got := watchMode(); got != "manual" {
		t.Fatalf("manual watch mode = %q, want manual", got)
	}
}

func TestWatchRunLockModeIsSharedAcrossWatchVariants(t *testing.T) {
	if watchRunLockMode != "watch" {
		t.Fatalf("expected shared watch lock mode, got %q", watchRunLockMode)
	}
}

func TestResolveWatchDefaultPortsReadsEnvExample(t *testing.T) {
	root := writeWatchEnvExample(t, "BROWSEROS_CDP_PORT=9001\nBROWSEROS_SERVER_PORT=9101\nBROWSEROS_EXTENSION_PORT=9301\n")

	ports, err := resolveWatchDefaultPorts(root)
	if err != nil {
		t.Fatalf("resolveWatchDefaultPorts returned error: %v", err)
	}

	want := proc.Ports{CDP: 9001, Server: 9101, Extension: 9301}
	if ports != want {
		t.Fatalf("expected watch ports %+v, got %+v", want, ports)
	}
}

func TestBuildWatchEnvForwardsProfileAndStateRoot(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("ROO_DIR", "")
	env, err := buildWatchEnv(proc.Ports{
		CDP:       9012,
		Server:    9123,
		Extension: 9321,
	}, "/tmp/roo-dev-profile")
	if err != nil {
		t.Fatalf("buildWatchEnv returned error: %v", err)
	}

	for _, want := range []string{
		"ROO_USER_DATA_DIR=/tmp/roo-dev-profile",
		"ROO_DIR=" + filepath.Join(home, ".roo-dev"),
		"BROWSEROS_DIR=" + filepath.Join(home, ".roo-dev"),
		"ROO_SERVER_PORT=9123",
	} {
		if !hasEnvEntry(env, want) {
			t.Fatalf("expected env to contain %q, got %#v", want, env)
		}
	}
}

func TestBuildWatchEnvHonorsAndNormalizesStateOverride(t *testing.T) {
	stateRoot := filepath.Join(t.TempDir(), "roo-state")
	t.Setenv("ROO_DIR", stateRoot)
	env, err := buildWatchEnv(proc.Ports{CDP: 9012, Server: 9123}, "/tmp/profile")
	if err != nil {
		t.Fatalf("buildWatchEnv returned error: %v", err)
	}
	if !hasEnvEntry(env, "ROO_DIR="+stateRoot) || !hasEnvEntry(env, "BROWSEROS_DIR="+stateRoot) {
		t.Fatalf("expected state override in %#v", env)
	}
}

func TestRooManualProcKeepsProductStateEnvironment(t *testing.T) {
	env := []string{"PATH=/bin", "ROO_DIR=/tmp/roo-state"}
	cfg := rooManualProcConfig(
		t.TempDir(),
		env,
		proc.Ports{CDP: 9012, Server: 9123},
		"/tmp/profile",
	)

	if !reflect.DeepEqual(cfg.Env, env) {
		t.Fatalf("expected manual Chromium env %#v, got %#v", env, cfg.Env)
	}
}

func hasEnvEntry(env []string, want string) bool {
	for _, got := range env {
		if got == want {
			return true
		}
	}
	return false
}

func writeWatchEnvExample(t *testing.T, contents string) string {
	t.Helper()
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, ".env.development.example"), []byte(contents), 0o644); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestBuildWatchEnvMovesLegacyDevStateOnce(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("ROO_DIR", "")
	legacy := filepath.Join(home, ".browseros-dev")
	if err := os.MkdirAll(filepath.Join(legacy, "db"), 0o755); err != nil {
		t.Fatal(err)
	}
	env, err := buildWatchEnv(proc.Ports{CDP: 9012, Server: 9123, Extension: 9321}, "/tmp/profile")
	if err != nil {
		t.Fatal(err)
	}
	if !hasEnvEntry(env, "ROO_DIR="+filepath.Join(home, ".roo-dev")) {
		t.Fatalf("expected the migrated dev dir in %#v", env)
	}
	if _, err := os.Stat(filepath.Join(home, ".roo-dev", "db")); err != nil {
		t.Fatalf("expected legacy data under .roo-dev: %v", err)
	}
	if _, err := os.Stat(legacy); !os.IsNotExist(err) {
		t.Fatalf("legacy dir should be gone, stat err=%v", err)
	}
}
