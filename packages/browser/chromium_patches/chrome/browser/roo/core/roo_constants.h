diff --git a/chrome/browser/roo/core/roo_constants.h b/chrome/browser/roo/core/roo_constants.h
new file mode 100644
index 0000000000000000000000000000000000000000..6c48a95fdd76940cb37bbb616f2662202ad53ba6
--- /dev/null
+++ b/chrome/browser/roo/core/roo_constants.h
@@ -0,0 +1,226 @@
+// Copyright 2024 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_ROO_CORE_ROO_CONSTANTS_H_
+#define CHROME_BROWSER_ROO_CORE_ROO_CONSTANTS_H_
+
+#include <cstddef>
+#include <string>
+#include <string_view>
+#include <vector>
+
+#include "base/command_line.h"
+#include "chrome/browser/roo/core/roo_switches.h"
+
+namespace browseros {
+
+inline bool IsURLOverridesDisabled() {
+  return base::CommandLine::ForCurrentProcess()->HasSwitch(
+      kDisableUrlOverrides);
+}
+
+// Roo installs no catalog extensions over the network: an empty feed URL makes
+// the loader skip the remote config fetch, and an empty update URL leaves
+// catalog extensions without an update source.
+inline constexpr char kExtensionFeedUrl[] = "";
+
+inline constexpr char kAgentExtensionId[] = "bflpfmnmnokmjhmgnolecpppdbdophmk";
+
+inline constexpr char kBugReporterExtensionId[] =
+    "adlpneommgkgeanpaekgoaolcpncohkf";
+
+// Catalog slot of the product's primary extension. Roo's own extension is
+// loaded by the launcher instead, so this id names no real extension.
+inline constexpr char kRooPrimaryExtensionId[] =
+    "gjohmeciopdblcfajhhmcimkbclfaefi";
+
+inline constexpr char kExtensionUpdateUrl[] = "";
+
+inline constexpr char kBrowserOSHost[] = "roo";
+
+struct BrowserOSURLRoute {
+  const char* virtual_path;
+  const char* extension_id;
+  const char* extension_page;
+  const char* extension_hash;
+};
+
+enum class BrowserOSExtensionProduct {
+  // Upstream extensions Roo never activates; kept so they can be cleaned up.
+  kInactive,
+  kRoo,
+};
+
+struct BrowserOSExtensionInfo {
+  const char* id;
+  bool is_pinned;
+  bool is_labelled;
+  BrowserOSExtensionProduct product;
+};
+
+inline constexpr BrowserOSExtensionInfo kBrowserOSExtensions[] = {
+    {kAgentExtensionId, false, false, BrowserOSExtensionProduct::kInactive},
+    {kBugReporterExtensionId, true, false,
+     BrowserOSExtensionProduct::kInactive},
+    {kRooPrimaryExtensionId, false, false, BrowserOSExtensionProduct::kRoo},
+};
+
+inline constexpr size_t kBrowserOSExtensionsCount =
+    sizeof(kBrowserOSExtensions) / sizeof(kBrowserOSExtensions[0]);
+
+inline bool IsBrowserOSExtensionProductActive(
+    BrowserOSExtensionProduct product) {
+  return product == BrowserOSExtensionProduct::kRoo;
+}
+
+inline const BrowserOSExtensionInfo* FindBrowserOSExtensionInfo(
+    const std::string& extension_id) {
+  for (const auto& info : kBrowserOSExtensions) {
+    if (extension_id == info.id) {
+      return &info;
+    }
+  }
+  return nullptr;
+}
+
+// Known means catalog membership, independent of the current product.
+inline bool IsKnownBrowserOSExtension(const std::string& extension_id) {
+  return FindBrowserOSExtensionInfo(extension_id) != nullptr;
+}
+
+// Active means the catalog entry belongs to the current BrowserOS product.
+inline bool IsActiveBrowserOSExtension(const std::string& extension_id) {
+  const BrowserOSExtensionInfo* info = FindBrowserOSExtensionInfo(extension_id);
+  return info && IsBrowserOSExtensionProductActive(info->product);
+}
+
+// Returns catalog IDs that should participate in current-product behavior.
+inline std::vector<std::string> GetActiveBrowserOSExtensionIds() {
+  std::vector<std::string> ids;
+  ids.reserve(kBrowserOSExtensionsCount);
+  for (const auto& info : kBrowserOSExtensions) {
+    if (IsBrowserOSExtensionProductActive(info.product)) {
+      ids.push_back(info.id);
+    }
+  }
+  return ids;
+}
+
+// Returns every managed catalog ID for cleanup and migration paths.
+inline std::vector<std::string> GetAllBrowserOSExtensionIds() {
+  std::vector<std::string> ids;
+  ids.reserve(kBrowserOSExtensionsCount);
+  for (const auto& info : kBrowserOSExtensions) {
+    ids.push_back(info.id);
+  }
+  return ids;
+}
+
+inline constexpr BrowserOSURLRoute kBrowserOSURLRoutes[] = {
+    {"/settings", kAgentExtensionId, "app.html", "/settings"},
+    {"/mcp", kAgentExtensionId, "app.html", "/mcp"},
+    {"/onboarding", kAgentExtensionId, "app.html", "/onboarding"},
+    {"/home", kRooPrimaryExtensionId, "newtab.html", ""},
+};
+
+inline constexpr size_t kBrowserOSURLRoutesCount =
+    sizeof(kBrowserOSURLRoutes) / sizeof(kBrowserOSURLRoutes[0]);
+
+inline const BrowserOSURLRoute* FindBrowserOSRoute(std::string_view path) {
+  for (const auto& route : kBrowserOSURLRoutes) {
+    if (path == route.virtual_path &&
+        IsActiveBrowserOSExtension(route.extension_id)) {
+      return &route;
+    }
+  }
+  return nullptr;
+}
+
+inline std::string GetBrowserOSExtensionURL(std::string_view virtual_path) {
+  if (IsURLOverridesDisabled()) {
+    return std::string();
+  }
+  const BrowserOSURLRoute* route = FindBrowserOSRoute(virtual_path);
+  if (!route) {
+    return std::string();
+  }
+  std::string url = std::string("chrome-extension://") + route->extension_id +
+                    "/" + route->extension_page;
+  if (route->extension_hash[0] != '\0') {
+    url += "#";
+    url += route->extension_hash;
+  }
+  return url;
+}
+
+inline std::string GetBrowserOSVirtualURL(std::string_view extension_id,
+                                          std::string_view extension_path,
+                                          std::string_view extension_ref) {
+  if (IsURLOverridesDisabled()) {
+    return std::string();
+  }
+
+  // Normalize ref - strip leading slash if present (handles both #ai and #/ai)
+  std::string normalized_ref(extension_ref);
+  if (!normalized_ref.empty() && normalized_ref[0] == '/') {
+    normalized_ref = normalized_ref.substr(1);
+  }
+
+  const BrowserOSURLRoute* fallback_route = nullptr;
+
+  for (const auto& route : kBrowserOSURLRoutes) {
+    if (!IsActiveBrowserOSExtension(route.extension_id)) {
+      continue;
+    }
+
+    if (extension_id != route.extension_id) {
+      continue;
+    }
+
+    // Compare path (handle leading slash)
+    std::string route_path = std::string("/") + route.extension_page;
+    if (extension_path != route_path &&
+        extension_path != route.extension_page) {
+      continue;
+    }
+
+    // Exact hash match - normalize route hash the same way (strip leading /)
+    std::string normalized_hash(route.extension_hash);
+    if (!normalized_hash.empty() && normalized_hash[0] == '/') {
+      normalized_hash = normalized_hash.substr(1);
+    }
+    if (normalized_ref == normalized_hash) {
+      return std::string("chrome://") + kBrowserOSHost + route.virtual_path;
+    }
+
+    // Track fallback: route with empty hash for same page
+    if (route.extension_hash[0] == '\0') {
+      fallback_route = &route;
+    }
+  }
+
+  // No exact match - use fallback if available
+  if (fallback_route) {
+    return std::string("chrome://") + kBrowserOSHost +
+           fallback_route->virtual_path;
+  }
+
+  return std::string();
+}
+
+inline bool IsBrowserOSPinnedExtension(const std::string& extension_id) {
+  const BrowserOSExtensionInfo* info = FindBrowserOSExtensionInfo(extension_id);
+  return info && IsBrowserOSExtensionProductActive(info->product) &&
+         info->is_pinned;
+}
+
+inline bool IsBrowserOSLabelledExtension(const std::string& extension_id) {
+  const BrowserOSExtensionInfo* info = FindBrowserOSExtensionInfo(extension_id);
+  return info && IsBrowserOSExtensionProductActive(info->product) &&
+         info->is_labelled;
+}
+
+}  // namespace browseros
+
+#endif  // CHROME_BROWSER_ROO_CORE_ROO_CONSTANTS_H_
