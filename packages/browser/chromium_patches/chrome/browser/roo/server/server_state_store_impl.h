diff --git a/chrome/browser/roo/server/server_state_store_impl.h b/chrome/browser/roo/server/server_state_store_impl.h
new file mode 100644
index 0000000000000000000000000000000000000000..f8ed434c929badbe9509f816e74e310de5016aef
--- /dev/null
+++ b/chrome/browser/roo/server/server_state_store_impl.h
@@ -0,0 +1,30 @@
+// Copyright 2024 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_ROO_SERVER_SERVER_STATE_STORE_IMPL_H_
+#define CHROME_BROWSER_ROO_SERVER_SERVER_STATE_STORE_IMPL_H_
+
+#include "chrome/browser/roo/server/server_state_store.h"
+
+namespace browseros {
+
+// Production implementation of ServerStateStore.
+// Uses server_utils functions to read/write state file on disk.
+class ServerStateStoreImpl : public ServerStateStore {
+ public:
+  ServerStateStoreImpl();
+  ~ServerStateStoreImpl() override;
+
+  ServerStateStoreImpl(const ServerStateStoreImpl&) = delete;
+  ServerStateStoreImpl& operator=(const ServerStateStoreImpl&) = delete;
+
+  // ServerStateStore implementation:
+  std::optional<server_utils::ServerState> Read() override;
+  bool Write(const server_utils::ServerState& state) override;
+  bool Delete() override;
+};
+
+}  // namespace browseros
+
+#endif  // CHROME_BROWSER_ROO_SERVER_SERVER_STATE_STORE_IMPL_H_
