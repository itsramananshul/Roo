diff --git a/chrome/browser/roo/server/roo_server_prefs.cc b/chrome/browser/roo/server/roo_server_prefs.cc
new file mode 100644
index 0000000000000000000000000000000000000000..f51c4d68583d0e6c648e88d0e63d057db8e3e861
--- /dev/null
+++ b/chrome/browser/roo/server/roo_server_prefs.cc
@@ -0,0 +1,49 @@
+// Copyright 2024 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/roo/server/roo_server_prefs.h"
+
+#include "components/prefs/pref_registry_simple.h"
+
+namespace browseros_server {
+
+// CDP server port
+const char kCDPServerPort[] = "roo.server.cdp_port";
+
+// Stable MCP proxy port
+const char kProxyPort[] = "roo.server.proxy_port";
+
+// Stable HTTPS MCP proxy port
+const char kProxyHttpsPort[] = "roo.server.proxy_https_port";
+
+// Sidecar backend server port
+const char kServerPort[] = "roo.server.server_port";
+
+// Allow remote connections to MCP server (security setting)
+const char kAllowRemoteInMCP[] = "roo.server.allow_remote_in_mcp";
+
+// Whether server restart has been requested (auto-reset after restart)
+const char kRestartServerRequested[] = "roo.server.restart_requested";
+
+// Current active browseros-server version (for observability)
+const char kServerVersion[] = "roo.server.version";
+
+// DEPRECATED prefs (kept for migration)
+const char kMCPServerPort[] = "roo.server.mcp_port";
+const char kMCPServerEnabled[] = "roo.server.mcp_enabled";
+
+void RegisterLocalStatePrefs(PrefRegistrySimple* registry) {
+  registry->RegisterIntegerPref(kCDPServerPort, kDefaultCDPPort);
+  registry->RegisterIntegerPref(kProxyPort, kDefaultProxyPort);
+  registry->RegisterIntegerPref(kProxyHttpsPort, kDefaultProxyHttpsPort);
+  registry->RegisterIntegerPref(kServerPort, kDefaultServerPort);
+  registry->RegisterBooleanPref(kAllowRemoteInMCP, false);
+  registry->RegisterBooleanPref(kRestartServerRequested, false);
+  registry->RegisterStringPref(kServerVersion, std::string());
+
+  // Deprecated prefs: register for migration reads
+  registry->RegisterIntegerPref(kMCPServerPort, 0);
+}
+
+}  // namespace browseros_server
