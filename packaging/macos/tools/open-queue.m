/*
 * Queues a link or document handed to the outer Roo.app for launch.sh.
 *
 * Roo.app is an AppleScript applet: macOS delivers links as kAEGetURL and
 * documents as open-document events to the applet, which runs this helper
 * with the URL string or file path. The applet then starts launch.sh, which
 * consumes the queue and opens the entries in Roo's browser profile.
 *
 * The queue format matches browser-launcher.m: one URL per line in
 * $ROO_DATA_ROOT/.pending-urls (or ~/Library/Application Support/Roo).
 *
 * Build: cc -fobjc-arc -framework Foundation -o roo-open-queue open-queue.m
 */
#import <Foundation/Foundation.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAX_QUEUED_URL_LENGTH 8192

static int data_root(char *out, size_t size) {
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

/* Only web pages and local files are handed on; nothing that could be read
   as a browser switch. */
static BOOL queueable(NSURL *url) {
  if (!url) return NO;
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

static NSURL *url_from_argument(NSString *argument) {
  NSString *lower = argument.lowercaseString;
  if ([lower hasPrefix:@"http://"] || [lower hasPrefix:@"https://"] ||
      [lower hasPrefix:@"file://"]) {
    return [NSURL URLWithString:argument];
  }
  if (argument.length == 0 || ![argument isAbsolutePath]) return nil;
  return [NSURL fileURLWithPath:argument isDirectory:NO];
}

int main(int argc, char **argv) {
  @autoreleasepool {
    NSMutableArray<NSString *> *lines = [NSMutableArray array];
    for (int i = 1; i < argc; i++) {
      NSString *argument =
          [NSString stringWithUTF8String:argv[i]];
      NSURL *url = argument ? url_from_argument(argument) : nil;
      if (queueable(url)) [lines addObject:url.absoluteString];
    }
    if (lines.count == 0) return 0;

    char root[PATH_MAX], queue[PATH_MAX];
    if (!data_root(root, sizeof root)) return 1;
    snprintf(queue, sizeof queue, "%s/.pending-urls", root);
    int fd = open(queue, O_WRONLY | O_CREAT | O_APPEND, 0600);
    if (fd < 0) return 1;
    flock(fd, LOCK_EX);
    for (NSString *line in lines) {
      const char *text = line.UTF8String;
      if (!text) continue;
      size_t length = strlen(text);
      if (write(fd, text, length) != (ssize_t)length ||
          write(fd, "\n", 1) != 1) {
        break;
      }
    }
    flock(fd, LOCK_UN);
    close(fd);
  }
  return 0;
}
