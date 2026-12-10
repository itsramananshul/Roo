diff --git a/chrome/browser/roo/core/roo_product_state.cc b/chrome/browser/roo/core/roo_product_state.cc
new file mode 100644
index 0000000000000000000000000000000000000000..8806b5320ba98f039e49bd8860be6e561bd4ddb5
--- /dev/null
+++ b/chrome/browser/roo/core/roo_product_state.cc
@@ -0,0 +1,75 @@
+// Copyright 2026 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/roo/core/roo_product_state.h"
+
+#include <optional>
+#include <string>
+#include <string_view>
+
+#include "base/base_paths.h"
+#include "base/environment.h"
+#include "base/files/file_util.h"
+#include "base/logging.h"
+#include "base/path_service.h"
+#include "base/strings/string_util.h"
+
+namespace browseros {
+namespace {
+
+constexpr base::cstring_view kDirectoryEnvironment = "ROO_BROWSER_DIR";
+constexpr base::FilePath::StringViewType kDirectoryName =
+    FILE_PATH_LITERAL(".roo-browser");
+// Read as a fallback for one release, never moved: another browser may own it.
+constexpr base::cstring_view kLegacyDirectoryEnvironment = "BROWSEROS_DIR";
+constexpr base::FilePath::StringViewType kLegacyDirectoryName =
+    FILE_PATH_LITERAL(".browseros");
+
+std::optional<base::FilePath> GetDirectoryOverride(
+    base::cstring_view environment_name) {
+  std::optional<std::string> value =
+      base::Environment::Create()->GetVar(environment_name);
+  if (!value.has_value()) {
+    return std::nullopt;
+  }
+  const std::string_view trimmed =
+      base::TrimWhitespaceASCII(*value, base::TRIM_ALL);
+  if (trimmed.empty()) {
+    return std::nullopt;
+  }
+  base::FilePath path = base::FilePath::FromUTF8Unsafe(trimmed);
+  if (!path.IsAbsolute()) {
+    LOG(WARNING) << "roo: Ignoring relative " << environment_name.c_str()
+                 << " override: " << path;
+    return std::nullopt;
+  }
+  return path;
+}
+
+}  // namespace
+
+base::FilePath GetProductStateDirectory(Product product) {
+  if (std::optional<base::FilePath> path =
+          GetDirectoryOverride(kDirectoryEnvironment)) {
+    return *path;
+  }
+  if (std::optional<base::FilePath> path =
+          GetDirectoryOverride(kLegacyDirectoryEnvironment)) {
+    return *path;
+  }
+
+  base::FilePath home;
+  if (!base::PathService::Get(base::DIR_HOME, &home)) {
+    LOG(ERROR) << "roo: Failed to resolve the product state root";
+    return base::FilePath();
+  }
+  const base::FilePath directory = home.Append(kDirectoryName);
+  const base::FilePath legacy = home.Append(kLegacyDirectoryName);
+  if (!base::DirectoryExists(directory) && base::DirectoryExists(legacy)) {
+    return legacy;
+  }
+  return directory;
+}
+
+}  // namespace browseros
