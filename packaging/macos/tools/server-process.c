// Copyright 2026 The Roo Authors.
// Records a sidecar's process identity before exec, then uses it to stop only
// the launcher child or the orphan of that same launcher.

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <libproc.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <unistd.h>

static int launch_with_lock(const char *lock_path, const char *launcher) {
  int fd = open(lock_path, O_RDWR | O_CREAT | O_NOFOLLOW, 0600);
  if (fd < 0) {
    perror("Roo could not open the profile launcher lock");
    return 1;
  }
  // A POSIX lock stays with the launcher across exec, but its browser and
  // server children do not inherit the lock across fork.
  struct flock lock = {.l_type = F_WRLCK, .l_whence = SEEK_SET};
  const char *status = "--profile-locked";
  if (fcntl(fd, F_SETLK, &lock) != 0) {
    int error = errno;
    close(fd);
    if (error != EACCES && error != EAGAIN) {
      errno = error;
      perror("Roo could not lock the profile launcher");
      return 1;
    }
    status = "--profile-busy";
  }
  execl("/bin/bash", "bash", launcher, status, (char *)NULL);
  perror("Roo could not start the launcher");
  return 1;
}

static int process_info(pid_t pid, struct proc_bsdinfo *info) {
  return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, info, sizeof(*info)) ==
         sizeof(*info);
}

static int remember(const char *state) {
  struct proc_bsdinfo info;
  if (!process_info(getpid(), &info)) return 0;

  char tmp[PATH_MAX];
  int len = snprintf(tmp, sizeof(tmp), "%s.XXXXXX", state);
  if (len < 0 || (size_t)len >= sizeof(tmp)) return 0;
  int fd = mkstemp(tmp);
  if (fd < 0) return 0;

  int written = dprintf(fd, "%d %" PRIu64 " %" PRIu64 "\n", getpid(),
                        info.pbi_start_tvsec, info.pbi_start_tvusec);
  int closed = close(fd);
  if (written >= 0 && closed == 0 && rename(tmp, state) == 0) return 1;
  unlink(tmp);
  return 0;
}

static int stop(const char *state, const char *expected, const char *owner) {
  FILE *file = fopen(state, "r");
  if (!file) return 3;
  int pid;
  uint64_t seconds, micros;
  char extra;
  int count = fscanf(file, "%d %" SCNu64 " %" SCNu64 " %c",
                     &pid, &seconds, &micros, &extra);
  fclose(file);
  if (count != 3 || pid <= 1) return 3;

  char *end;
  long parent = strtol(owner, &end, 10);
  if (*owner == '\0' || *end != '\0' || parent <= 0 || parent > INT_MAX)
    return 1;

  char path[PROC_PIDPATHINFO_MAXSIZE];
  char resolved[PATH_MAX];
  if (!realpath(expected, resolved) ||
      proc_pidpath(pid, path, sizeof(path)) <= 0 ||
      strcmp(path, resolved) != 0)
    return 3;

  struct proc_bsdinfo info;
  if (!process_info(pid, &info) ||
      info.pbi_start_tvsec != seconds || info.pbi_start_tvusec != micros ||
      info.pbi_ppid != parent)
    return 3;

  if (kill(pid, SIGTERM) == 0) return 0;
  return errno == ESRCH ? 3 : 1;
}

int main(int argc, char **argv) {
  if (argc == 4 && strcmp(argv[1], "lock") == 0)
    return launch_with_lock(argv[2], argv[3]);
  if (argc >= 4 && strcmp(argv[1], "run") == 0) {
    if (!remember(argv[2])) {
      fputs("Roo could not record the profile server identity\n", stderr);
      return 1;
    }
    execv(argv[3], argv + 3);
    perror("Roo could not start the profile server");
    return 1;
  }
  if (argc == 5 && strcmp(argv[1], "stop") == 0)
    return stop(argv[2], argv[3], argv[4]);
  return 2;
}
