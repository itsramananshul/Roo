/*
 * The main executable of the browser bundle inside Roo.app
 * (Roo.app/Contents/Resources/Browser.app).
 *
 * Roo.app starts the browser through launch.sh, which passes the profile
 * directory, the debugging port and Roo's extension. Opening the inner
 * Browser.app any other way (a Dock item kept from a running Roo, Finder,
 * Spotlight) used to start the browser with no arguments: a fresh default
 * profile with the upstream welcome screen, no history and no Roo extension.
 *
 * This launcher sits in front of the real browser executable:
 *   - started with --user-data-dir (launch.sh, or the browser relaunching
 *     itself), it execs the real executable with the same arguments;
 *   - started without it, it opens Roo.app instead, which starts the browser
 *     properly or brings the running one forward.
 *
 * A marker file limits the redirect to once every few seconds, so a chain of
 * opens can never loop; a second bare start in that window just exits.
 *
 * Build: cc -O2 -DREAL_EXECUTABLE='"<name>"' -o <launcher> browser-launcher.c
 */
#include <errno.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifndef REAL_EXECUTABLE
#error "REAL_EXECUTABLE must name the browser executable next to this one"
#endif

#define REDIRECT_WINDOW_SECONDS 10

/* Overridable so the redirect can be tested without opening an app. */
#ifndef OPEN_TOOL
#define OPEN_TOOL "/usr/bin/open"
#endif

static int has_user_data_dir(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (strncmp(argv[i], "--user-data-dir=", 16) == 0 ||
        strcmp(argv[i], "--user-data-dir") == 0) {
      return 1;
    }
  }
  return 0;
}

/* Strips the last path component in place; returns 0 when there is none. */
static int parent(char *path) {
  char *slash = strrchr(path, '/');
  if (!slash || slash == path) return 0;
  *slash = '\0';
  return 1;
}

static int ends_with(const char *s, const char *suffix) {
  size_t n = strlen(s), m = strlen(suffix);
  return n >= m && strcmp(s + n - m, suffix) == 0;
}

/* True when another bare start redirected a moment ago; records this one. */
static int redirected_recently(void) {
  const char *home = getenv("HOME");
  if (!home) return 0;
  char marker[PATH_MAX];
  snprintf(marker, sizeof marker,
           "%s/Library/Application Support/Roo/.browser-launch-redirect", home);
  struct stat st;
  time_t now = time(NULL);
  if (stat(marker, &st) == 0 && now - st.st_mtime < REDIRECT_WINDOW_SECONDS &&
      now >= st.st_mtime) {
    return 1;
  }
  FILE *f = fopen(marker, "w");
  if (f) fclose(f);
  return 0;
}

int main(int argc, char **argv) {
  char raw[PATH_MAX];
  uint32_t size = sizeof raw;
  char self[PATH_MAX];
  if (_NSGetExecutablePath(raw, &size) != 0 || !realpath(raw, self)) {
    fprintf(stderr, "roo launcher: cannot resolve its own path\n");
    return 1;
  }

  char real[PATH_MAX];
  char dir[PATH_MAX];
  strlcpy(dir, self, sizeof dir);
  parent(dir); /* .../Browser.app/Contents/MacOS */
  snprintf(real, sizeof real, "%s/%s", dir, REAL_EXECUTABLE);

  if (!has_user_data_dir(argc, argv)) {
    /* MacOS -> Contents -> Browser.app -> Resources -> Contents -> Roo.app */
    char outer[PATH_MAX];
    strlcpy(outer, dir, sizeof outer);
    int ok = 1;
    for (int i = 0; i < 5 && ok; i++) ok = parent(outer);
    struct stat st;
    char launch_script[PATH_MAX];
    snprintf(launch_script, sizeof launch_script,
             "%s/Contents/Resources/launch.sh", outer);
    if (ok && ends_with(outer, ".app") && stat(launch_script, &st) == 0) {
      if (redirected_recently()) return 0;
      char *open_argv[] = {OPEN_TOOL, outer, NULL};
      execv(open_argv[0], open_argv);
      fprintf(stderr, "roo launcher: cannot run open: %s\n", strerror(errno));
      return 1;
    }
    /* Not inside Roo.app (a bare copy of the browser): start it as is. */
  }

  argv[0] = real;
  execv(real, argv);
  fprintf(stderr, "roo launcher: cannot start %s: %s\n", real, strerror(errno));
  return 1;
}
