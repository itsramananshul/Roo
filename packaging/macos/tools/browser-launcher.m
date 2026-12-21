/*
 * The main executable of the browser bundle inside Roo.app
 * (Roo.app/Contents/Resources/Browser.app).
 *
 * Roo.app starts the browser through launch.sh, which passes the profile
 * directory, the debugging port and Roo's settings. Opening the inner
 * Browser.app any other way (a Dock item kept from a running Roo, Finder,
 * Spotlight, or a link clicked while Roo is the default browser and closed)
 * used to start the browser with no arguments: a fresh default profile with
 * the upstream welcome screen, no history and no Roo extension.
 *
 * This launcher sits in front of the real browser executable:
 *   - started with --user-data-dir (launch.sh, or the browser relaunching
 *     itself), it execs the real executable with the same arguments;
 *   - started without it, it collects the links and files macOS asked it to
 *     open (a clicked link arrives as an Apple Event, not as an argument),
 *     leaves them in a queue file for launch.sh, and opens Roo.app, which
 *     starts the browser properly with them or hands them to the running one.
 *
 * While Roo runs, macOS sends links straight to the running browser; this
 * launcher only sees the ones that start Roo.
 *
 * A marker file limits the redirect to once every few seconds, so a chain of
 * opens can never loop; a second bare start in that window only queues its
 * links (launch.sh picks them up once the browser is up) and exits.
 *
 * Build: cc -fobjc-arc -framework AppKit -DREAL_EXECUTABLE='"<name>"' \
 *          -o <launcher> browser-launcher.m
 */
#import <AppKit/AppKit.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifndef REAL_EXECUTABLE
#error "REAL_EXECUTABLE must name the browser executable next to this one"
#endif

#define REDIRECT_WINDOW_SECONDS 10
/* How long a bare start waits for macOS to say what it should open. */
#define OPEN_EVENT_WAIT_SECONDS 2.0
#define MAX_QUEUED_URL_LENGTH 8192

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

static int data_root(char *out, size_t size) {
#ifdef TEST_DATA_ROOT
  /* Tests build the launcher with their own folder. */
  strlcpy(out, TEST_DATA_ROOT, size);
  mkdir(out, 0700);
  return 1;
#endif
  const char *override = getenv("ROO_DATA_ROOT");
  if (override && *override) {
    if (strlcpy(out, override, size) >= size) return 0;
    mkdir(out, 0700);
    return 1;
  }
  const char *home = getenv("HOME");
  if (!home) return 0;
  snprintf(out, size, "%s/Library/Application Support/Roo", home);
  mkdir(out, 0700);
  return 1;
}

/* True when another bare start redirected a moment ago; records this one. */
static int redirected_recently(void) {
  char root[PATH_MAX], marker[PATH_MAX];
  if (!data_root(root, sizeof root)) return 0;
  snprintf(marker, sizeof marker, "%s/.browser-launch-redirect", root);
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

/* Only web pages and local files are handed on; nothing that could be read
   as a browser switch. */
static BOOL queueable(NSURL *url) {
  NSString *scheme = url.scheme.lowercaseString;
  if (!([scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"] ||
        [scheme isEqualToString:@"file"])) {
    return NO;
  }
  NSString *text = url.absoluteString;
  if (text.length == 0 || text.length > MAX_QUEUED_URL_LENGTH) return NO;
  return [text rangeOfCharacterFromSet:[NSCharacterSet newlineCharacterSet]]
             .location == NSNotFound;
}

/* Appends the links to the queue launch.sh reads (one per line). */
static void queue_urls(NSArray<NSURL *> *urls) {
  if (urls.count == 0) return;
  char root[PATH_MAX], queue[PATH_MAX];
  if (!data_root(root, sizeof root)) return;
  snprintf(queue, sizeof queue, "%s/.pending-urls", root);
  int fd = open(queue, O_WRONLY | O_CREAT | O_APPEND, 0600);
  if (fd < 0) return;
  flock(fd, LOCK_EX);
  for (NSURL *url in urls) {
    const char *line = url.absoluteString.UTF8String;
    if (!line) continue;
    write(fd, line, strlen(line));
    write(fd, "\n", 1);
  }
  flock(fd, LOCK_UN);
  close(fd);
}

/* Receives what macOS asked this start to open. */
@interface RooOpenRequests : NSObject <NSApplicationDelegate>
@property(nonatomic, strong) NSMutableArray<NSURL *> *urls;
@property(nonatomic) BOOL answered;
@end

@implementation RooOpenRequests
- (instancetype)init {
  if ((self = [super init])) _urls = [NSMutableArray array];
  return self;
}

- (void)applicationWillFinishLaunching:(NSNotification *)notification {
  [[NSAppleEventManager sharedAppleEventManager]
      setEventHandler:self
          andSelector:@selector(handleGetURL:withReplyEvent:)
        forEventClass:kInternetEventClass
           andEventID:kAEGetURL];
}

- (void)handleGetURL:(NSAppleEventDescriptor *)event
      withReplyEvent:(NSAppleEventDescriptor *)reply {
  NSString *text = [event paramDescriptorForKeyword:keyDirectObject].stringValue;
  NSURL *url = text ? [NSURL URLWithString:text] : nil;
  if (url && queueable(url)) [self.urls addObject:url];
  self.answered = YES;
}

/* Files (an .html or .pdf opened with Roo) and, on some paths, links. */
- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
  for (NSURL *url in urls) {
    if (queueable(url)) [self.urls addObject:url];
  }
  self.answered = YES;
}

/* A plain launch (Dock, Finder, Spotlight) with nothing to open. */
- (BOOL)applicationShouldHandleReopen:(NSApplication *)app
                    hasVisibleWindows:(BOOL)flag {
  self.answered = YES;
  return NO;
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  // An open-application event arrives before this when nothing is to be
  // opened; links and files arrive before it too. Give a late link a moment.
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 300 * NSEC_PER_MSEC),
                 dispatch_get_main_queue(), ^{
                   self.answered = YES;
                 });
}
@end

/* Runs just long enough for macOS to deliver what this start should open. */
static NSArray<NSURL *> *collect_open_requests(void) {
  @autoreleasepool {
    NSApplication *app = [NSApplication sharedApplication];
    // No Dock icon or menu bar for this short-lived helper.
    [app setActivationPolicy:NSApplicationActivationPolicyProhibited];
    RooOpenRequests *requests = [[RooOpenRequests alloc] init];
    app.delegate = requests;
    [app finishLaunching];
    NSDate *deadline =
        [NSDate dateWithTimeIntervalSinceNow:OPEN_EVENT_WAIT_SECONDS];
    while (!requests.answered && [deadline timeIntervalSinceNow] > 0) {
      NSEvent *event =
          [app nextEventMatchingMask:NSEventMaskAny
                           untilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]
                              inMode:NSDefaultRunLoopMode
                             dequeue:YES];
      if (event) [app sendEvent:event];
    }
    return [requests.urls copy];
  }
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
      // ROO_LAUNCHER_SKIP_EVENTS: tests start the launcher outside
      // LaunchServices, where no open event ever comes.
      if (!getenv("ROO_LAUNCHER_SKIP_EVENTS")) queue_urls(collect_open_requests());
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
