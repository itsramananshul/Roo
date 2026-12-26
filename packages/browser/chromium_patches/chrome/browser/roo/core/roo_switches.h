diff --git a/chrome/browser/roo/core/roo_switches.h b/chrome/browser/roo/core/roo_switches.h
new file mode 100644
index 0000000000000000000000000000000000000000..2123ac7504ab05e3d6102edbc891bb37efbabc67
--- /dev/null
+++ b/chrome/browser/roo/core/roo_switches.h
@@ -0,0 +1,36 @@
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
+// Passed by Roo's launcher for the first start after an update closed Roo:
+// every profile that was open gets its windows and tabs back, whatever its
+// startup setting is. Applies to that one start only.
+inline constexpr char kRestoreTabsOnce[] = "roo-restore-tabs-once";
+}  // namespace browseros
+
+#endif  // CHROME_BROWSER_ROO_CORE_ROO_SWITCHES_H_
