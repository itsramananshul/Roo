diff --git a/chrome/browser/roo/server/server_process_launcher.cc b/chrome/browser/roo/server/server_process_launcher.cc
new file mode 100644
index 0000000000000000000000000000000000000000..5efc75db5fb92384f7fbc8e85479a39984b16380
--- /dev/null
+++ b/chrome/browser/roo/server/server_process_launcher.cc
@@ -0,0 +1,15 @@
+// Copyright 2026 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/roo/server/server_process_launcher.h"
+
+#include "base/process/launch.h"
+
+namespace browseros {
+
+base::Process LaunchServerProcess(const base::CommandLine& command_line) {
+  return base::LaunchProcess(command_line, {});
+}
+
+}  // namespace browseros
