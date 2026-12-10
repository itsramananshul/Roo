diff --git a/chrome/browser/roo/core/roo_switches.h b/chrome/browser/roo/core/roo_switches.h
new file mode 100644
index 0000000000000000000000000000000000000000..6a93acc7f3f41cb35d44ca1ea3b3b4b5adf8163e
--- /dev/null
+++ b/chrome/browser/roo/core/roo_switches.h
@@ -0,0 +1,32 @@
+// Copyright 2024 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_ROO_CORE_ROO_SWITCHES_H_
+#define CHROME_BROWSER_ROO_CORE_ROO_SWITCHES_H_
+
+namespace browseros {
+
+inline constexpr char kDisableServer[] = "disable-roo-server";
+inline constexpr char kDisableServerUpdater[] =
+    "disable-roo-server-updater";
+inline constexpr char kServerAppcastUrl[] = "roo-server-appcast-url";
+inline constexpr char kServerResourcesDir[] = "roo-server-resources-dir";
+inline constexpr char kCDPPort[] = "roo-cdp-port";
+inline constexpr char kProxyPort[] = "roo-proxy-port";
+inline constexpr char kServerPort[] = "roo-server-port";
+inline constexpr char kDisableExtensions[] = "disable-roo-extensions";
+inline constexpr char kExtensionsUrl[] = "roo-extensions-url";
+inline constexpr char kDisableUrlOverrides[] =
+    "roo-disable-url-overrides";
+inline constexpr char kSparkleUrl[] = "roo-sparkle-url";
+inline constexpr char kSparkleForceCheck[] = "roo-sparkle-force-check";
+inline constexpr char kSparkleDryRun[] = "sparkle-dry-run";
+inline constexpr char kSparkleSkipSignature[] = "sparkle-skip-signature";
+inline constexpr char kSparkleSpoofVersion[] = "sparkle-spoof-version";
+inline constexpr char kSparkleVerbose[] = "sparkle-verbose";
+inline constexpr char kBrowserOSProduct[] = "roo-product";
+inline constexpr char kDockIcon[] = "roo-dock-icon";
+}  // namespace browseros
+
+#endif  // CHROME_BROWSER_ROO_CORE_ROO_SWITCHES_H_
