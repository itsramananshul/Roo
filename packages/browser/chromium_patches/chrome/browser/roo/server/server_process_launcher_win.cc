diff --git a/chrome/browser/roo/server/server_process_launcher_win.cc b/chrome/browser/roo/server/server_process_launcher_win.cc
new file mode 100644
index 0000000000000000000000000000000000000000..18b9ebdcc0710bfb9971cb69dafd65b6ae7b0243
--- /dev/null
+++ b/chrome/browser/roo/server/server_process_launcher_win.cc
@@ -0,0 +1,85 @@
+// Copyright 2026 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/roo/server/server_process_launcher.h"
+
+#include <windows.h>
+
+#include <string>
+
+#include "base/command_line.h"
+#include "base/logging.h"
+#include "base/process/launch.h"
+#include "base/threading/scoped_thread_priority.h"
+#include "base/win/scoped_handle.h"
+#include "base/win/scoped_process_information.h"
+#include "base/win/startup_information.h"
+
+namespace browseros {
+
+namespace {
+
+// Job object that holds the managed server. Its handle is never closed, so the
+// OS closes it when the browser process exits (crashes included), and
+// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE then ends the server too.
+HANDLE GetServerJobObject() {
+  static HANDLE job = []() -> HANDLE {
+    base::win::ScopedHandle handle(::CreateJobObject(nullptr, nullptr));
+    if (!handle.is_valid()) {
+      DPLOG(ERROR) << "roo: Failed to create managed server job object";
+      return nullptr;
+    }
+    if (!base::SetJobObjectLimitFlags(handle.get(),
+                                      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)) {
+      DPLOG(ERROR) << "roo: Failed to set managed server job limits";
+      return nullptr;
+    }
+    return handle.release();
+  }();
+  return job;
+}
+
+}  // namespace
+
+base::Process LaunchServerProcess(const base::CommandLine& command_line) {
+  base::win::StartupInformation startup_info;
+  STARTUPINFO* startup_info_ptr = startup_info.startup_info();
+  startup_info_ptr->dwFlags |= STARTF_USESHOWWINDOW;
+  startup_info_ptr->wShowWindow = SW_HIDE;
+
+  HANDLE job = GetServerJobObject();
+  // Start suspended so the server cannot spawn children before it is in the
+  // job.
+  DWORD flags = CREATE_NO_WINDOW;
+  if (job) {
+    flags |= CREATE_SUSPENDED;
+  }
+
+  PROCESS_INFORMATION raw_process_info = {};
+  std::wstring writable_command_line = command_line.GetCommandLineString();
+  SCOPED_MAY_LOAD_LIBRARY_AT_BACKGROUND_PRIORITY();
+  if (!::CreateProcessW(nullptr, writable_command_line.data(), nullptr, nullptr,
+                        FALSE, flags, nullptr, nullptr, startup_info_ptr,
+                        &raw_process_info)) {
+    DPLOG(ERROR) << "roo: Failed to launch managed server";
+    return base::Process();
+  }
+
+  base::win::ScopedProcessInformation process_info(raw_process_info);
+  if (job) {
+    if (!::AssignProcessToJobObject(job, process_info.process_handle())) {
+      DPLOG(ERROR) << "roo: Failed to put managed server in its job object";
+    }
+    if (::ResumeThread(process_info.thread_handle()) ==
+        static_cast<DWORD>(-1)) {
+      DPLOG(ERROR) << "roo: Failed to resume managed server";
+      base::Process process(process_info.TakeProcessHandle());
+      process.Terminate(/*exit_code=*/1, /*wait=*/false);
+      return base::Process();
+    }
+  }
+  return base::Process(process_info.TakeProcessHandle());
+}
+
+}  // namespace browseros
