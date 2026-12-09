package cmd

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveDevTargetReadsDevelopmentEnvPorts(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, ".env.development"), []byte(
		"ROO_CDP_PORT=9101\nROO_SERVER_PORT=9201\nROO_EXTENSION_PORT=9301\n",
	), 0o644); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("ROO_DIR", "")

	target, err := resolveResetTarget(root, resetTargetOptions{Target: "dev"})
	if err != nil {
		t.Fatal(err)
	}

	if target.Ports == nil || target.Ports.CDP != 9101 || target.Ports.Server != 9201 || target.Ports.Extension != 9301 {
		t.Fatalf("unexpected ports: %#v", target.Ports)
	}
	if target.RooDir != filepath.Join(home, ".roo-dev") {
		t.Fatalf("unexpected state dir: %s", target.RooDir)
	}
	if len(target.BrowserUserDataDirs) != 2 {
		t.Fatalf("unexpected browser user data dirs: %#v", target.BrowserUserDataDirs)
	}
}

func TestResolveDevTargetFallsBackToExampleEnvPortsWithLegacyKeys(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, ".env.development.example"), []byte(
		"BROWSEROS_CDP_PORT=9000\nBROWSEROS_SERVER_PORT=9100\nBROWSEROS_EXTENSION_PORT=9300\n",
	), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", t.TempDir())
	t.Setenv("ROO_DIR", "")

	target, err := resolveResetTarget(root, resetTargetOptions{Target: "dev"})
	if err != nil {
		t.Fatal(err)
	}

	if target.Ports == nil || target.Ports.CDP != 9000 || target.Ports.Server != 9100 || target.Ports.Extension != 9300 {
		t.Fatalf("unexpected ports: %#v", target.Ports)
	}
}

func TestResolveDevTargetKeepsWatchOwnershipWithStateOverrides(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	state := filepath.Join(t.TempDir(), "redirected-state")
	t.Setenv("ROO_DIR", state)
	for _, override := range []string{"", filepath.Join(t.TempDir(), "flag-state")} {
		target, err := resolveResetTarget(t.TempDir(), resetTargetOptions{Target: "dev", RooDir: override})
		if err != nil {
			t.Fatal(err)
		}
		if target.WatchRunStateDir != filepath.Join(home, ".roo-dev", "runs") {
			t.Fatalf("state override redirected watch ownership metadata: %s", target.WatchRunStateDir)
		}
	}
}

func TestReadPortsFromEnvFileStripsHashComments(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".env")
	if err := os.WriteFile(path, []byte(
		"ROO_CDP_PORT=9005#comment\nROO_SERVER_PORT=9105 # comment\nROO_EXTENSION_PORT=9305\n",
	), 0o644); err != nil {
		t.Fatal(err)
	}

	ports, ok, err := readPortsFromEnvFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !ok {
		t.Fatal("expected ports to be found")
	}
	if ports.CDP != 9005 || ports.Server != 9105 || ports.Extension != 9305 {
		t.Fatalf("unexpected ports: %#v", ports)
	}
}

func TestResolveProdTargetUsesRooStateRoot(t *testing.T) {
	root := t.TempDir()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("ROO_DIR", "")

	target, err := resolveResetTarget(root, resetTargetOptions{Target: "prod"})
	if err != nil {
		t.Fatal(err)
	}

	if target.RooDir != filepath.Join(home, ".roo") {
		t.Fatalf("unexpected state dir: %s", target.RooDir)
	}
	if target.Ports != nil {
		t.Fatalf("prod target should not clear ports by default: %#v", target.Ports)
	}
}

func TestReadPortsFromEnvFilePrefersRooKeys(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".env")
	if err := os.WriteFile(path, []byte(
		"BROWSEROS_CDP_PORT=1\nROO_CDP_PORT=9006\nROO_SERVER_PORT=9106\nBROWSEROS_SERVER_PORT=2\nROO_EXTENSION_PORT=9306\n",
	), 0o644); err != nil {
		t.Fatal(err)
	}
	ports, ok, err := readPortsFromEnvFile(path)
	if err != nil || !ok {
		t.Fatalf("expected ports, got ok=%v err=%v", ok, err)
	}
	if ports.CDP != 9006 || ports.Server != 9106 || ports.Extension != 9306 {
		t.Fatalf("ROO_ keys should win: %#v", ports)
	}
}

func TestResolveTargetsFallBackToLegacyStateDirs(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("ROO_DIR", "")
	for _, dir := range []string{".browseros", ".browseros-dev"} {
		if err := os.MkdirAll(filepath.Join(home, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for target, want := range map[string]string{"dev": ".browseros-dev", "prod": ".browseros"} {
		resolved, err := resolveResetTarget(t.TempDir(), resetTargetOptions{Target: target, Ports: "9000,9100,9300"})
		if err != nil {
			t.Fatal(err)
		}
		if resolved.RooDir != filepath.Join(home, want) {
			t.Fatalf("%s target: expected legacy dir %s, got %s", target, want, resolved.RooDir)
		}
	}
}

func TestResolveDevTargetHonorsLegacyStateEnv(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	state := filepath.Join(t.TempDir(), "legacy-env-state")
	t.Setenv("ROO_DIR", "")
	os.Unsetenv("ROO_DIR")
	t.Setenv("BROWSEROS_DIR", state)
	target, err := resolveResetTarget(t.TempDir(), resetTargetOptions{Target: "dev", Ports: "9000,9100,9300"})
	if err != nil {
		t.Fatal(err)
	}
	if target.RooDir != state {
		t.Fatalf("expected BROWSEROS_DIR fallback %s, got %s", state, target.RooDir)
	}
}
