package cmd

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"browseros-dev/proc"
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
	t.Setenv("BROWSEROS_DIR", "")
	env, err := buildWatchEnv(proc.Ports{
		CDP:       9012,
		Server:    9123,
		Extension: 9321,
	}, "/tmp/browseros-dev")
	if err != nil {
		t.Fatalf("buildWatchEnv returned error: %v", err)
	}

	for _, want := range []string{
		"BROWSEROS_USER_DATA_DIR=/tmp/browseros-dev",
		"BROWSEROS_DIR=" + filepath.Join(home, ".browseros-dev"),
	} {
		if !hasEnvEntry(env, want) {
			t.Fatalf("expected env to contain %q, got %#v", want, env)
		}
	}
}

func TestBuildWatchEnvHonorsAndNormalizesStateOverride(t *testing.T) {
	stateRoot := filepath.Join(t.TempDir(), "browseros-state")
	t.Setenv("BROWSEROS_DIR", stateRoot)
	env, err := buildWatchEnv(proc.Ports{CDP: 9012, Server: 9123}, "/tmp/profile")
	if err != nil {
		t.Fatalf("buildWatchEnv returned error: %v", err)
	}
	if !hasEnvEntry(env, "BROWSEROS_DIR="+stateRoot) {
		t.Fatalf("expected state override in %#v", env)
	}
}

func TestBrowserOSManualProcKeepsProductStateEnvironment(t *testing.T) {
	env := []string{"PATH=/bin", "BROWSEROS_DIR=/tmp/browseros-state"}
	cfg := browserOSManualProcConfig(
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
