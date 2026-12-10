diff --git a/chrome/browser/roo/server/test/mock_process_controller.h b/chrome/browser/roo/server/test/mock_process_controller.h
new file mode 100644
index 0000000000000000000000000000000000000000..b78bb50928ee1e2fa138083c1d0e41b2a7a4c7d5
--- /dev/null
+++ b/chrome/browser/roo/server/test/mock_process_controller.h
@@ -0,0 +1,38 @@
+// Copyright 2024 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_ROO_SERVER_TEST_MOCK_PROCESS_CONTROLLER_H_
+#define CHROME_BROWSER_ROO_SERVER_TEST_MOCK_PROCESS_CONTROLLER_H_
+
+#include "chrome/browser/roo/server/process_controller.h"
+#include "testing/gmock/include/gmock/gmock.h"
+
+namespace browseros {
+
+class MockProcessController : public ProcessController {
+ public:
+  MockProcessController();
+  ~MockProcessController() override;
+
+  MockProcessController(const MockProcessController&) = delete;
+  MockProcessController& operator=(const MockProcessController&) = delete;
+
+  MOCK_METHOD(LaunchResult,
+              Launch,
+              (const ServerLaunchConfig&),
+              (override));
+  MOCK_METHOD(void, Terminate, (base::Process*, bool), (override));
+  MOCK_METHOD(bool,
+              WaitForExitWithTimeout,
+              (base::Process*, base::TimeDelta, int*),
+              (override));
+  MOCK_METHOD(bool, Exists, (base::ProcessId), (override));
+  MOCK_METHOD(std::optional<int64_t>, GetCreationTime, (base::ProcessId),
+              (override));
+  MOCK_METHOD(bool, Kill, (base::ProcessId, base::TimeDelta), (override));
+};
+
+}  // namespace browseros
+
+#endif  // CHROME_BROWSER_ROO_SERVER_TEST_MOCK_PROCESS_CONTROLLER_H_
