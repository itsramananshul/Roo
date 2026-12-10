diff --git a/chrome/browser/roo/server/roo_server_prefs.h b/chrome/browser/roo/server/roo_server_prefs.h
new file mode 100644
index 0000000000000000000000000000000000000000..214c0b6ebaa1a6850d0844447560f8e48550a2c3
--- /dev/null
+++ b/chrome/browser/roo/server/roo_server_prefs.h
@@ -0,0 +1,37 @@
+// Copyright 2024 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_ROO_SERVER_ROO_SERVER_PREFS_H_
+#define CHROME_BROWSER_ROO_SERVER_ROO_SERVER_PREFS_H_
+
+
+class PrefRegistrySimple;
+
+namespace browseros_server {
+
+// Default ports for the baked server product.
+inline constexpr int kDefaultCDPPort = 9110;
+inline constexpr int kDefaultProxyPort = 9010;
+inline constexpr int kDefaultProxyHttpsPort = 9011;
+inline constexpr int kDefaultServerPort = 9210;
+
+// Preference keys for BrowserOS server configuration
+extern const char kCDPServerPort[];
+extern const char kProxyPort[];
+extern const char kProxyHttpsPort[];
+extern const char kServerPort[];
+extern const char kAllowRemoteInMCP[];
+extern const char kRestartServerRequested[];
+extern const char kServerVersion[];
+
+// Deprecated prefs (kept for migration, will be removed in future)
+extern const char kMCPServerPort[];     // DEPRECATED: migrated to kProxyPort
+extern const char kMCPServerEnabled[];  // DEPRECATED: no longer used
+
+// Registers BrowserOS server preferences in Local State (browser-wide prefs)
+void RegisterLocalStatePrefs(PrefRegistrySimple* registry);
+
+}  // namespace browseros_server
+
+#endif  // CHROME_BROWSER_ROO_SERVER_ROO_SERVER_PREFS_H_
