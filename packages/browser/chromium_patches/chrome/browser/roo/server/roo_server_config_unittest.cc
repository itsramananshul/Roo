diff --git a/chrome/browser/roo/server/roo_server_config_unittest.cc b/chrome/browser/roo/server/roo_server_config_unittest.cc
new file mode 100644
index 0000000000000000000000000000000000000000..192435ad8c7fb2c9580b4da52020220e95bc5a0a
--- /dev/null
+++ b/chrome/browser/roo/server/roo_server_config_unittest.cc
@@ -0,0 +1,121 @@
+// Copyright 2024 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/roo/server/roo_server_config.h"
+
+#include <string_view>
+
+#include "testing/gtest/include/gtest/gtest.h"
+
+namespace browseros {
+namespace {
+
+base::FilePath::StringType ToPathString(base::FilePath::StringViewType value) {
+  return base::FilePath::StringType(value.begin(), value.end());
+}
+
+ServerLaunchConfig BuildLaunchConfig() {
+  ServerLaunchConfig config;
+  config.config_file_name = FILE_PATH_LITERAL("config.json");
+  config.health_path = "/system/health";
+  config.log_name = "test server";
+  config.enable_updater = true;
+
+  config.ports.cdp = 9222;
+  config.ports.server = 9230;
+  config.ports.proxy = 9250;
+
+  config.paths.exe = base::FilePath(FILE_PATH_LITERAL("server"));
+  config.paths.execution = base::FilePath(FILE_PATH_LITERAL("execution"));
+
+  config.identity.install_id = "install-id";
+  config.identity.browseros_version = "1.2.3";
+  config.identity.chromium_version = "140.0.0.0";
+  config.allow_remote_in_mcp = true;
+
+  return config;
+}
+
+TEST(RooServerConfigTest, ProductIsRoo) {
+  EXPECT_EQ(Product::kRoo, GetProduct());
+}
+
+TEST(RooServerConfigTest, DescriptorMatchesRooServer) {
+  const ManagedServerDescriptor& descriptor = GetManagedServerDescriptor();
+
+  EXPECT_EQ(Product::kRoo, descriptor.product);
+  EXPECT_EQ(std::string_view("Roo server"), descriptor.log_name);
+  EXPECT_EQ(base::FilePath::StringType(FILE_PATH_LITERAL("RooServer")),
+            ToPathString(descriptor.bundle_dir));
+  EXPECT_EQ(base::FilePath::StringType(FILE_PATH_LITERAL("roo-server")),
+            ToPathString(descriptor.binary_name));
+  EXPECT_EQ(base::FilePath::StringType(FILE_PATH_LITERAL("config.json")),
+            ToPathString(descriptor.config_file_name));
+  EXPECT_EQ(std::string_view("/system/health"), descriptor.health_path);
+
+  // Roo's installer updates the server; nothing is fetched over the air.
+  EXPECT_FALSE(descriptor.enable_updater);
+  EXPECT_TRUE(descriptor.updater.appcast_url.empty());
+  EXPECT_TRUE(descriptor.updater.alpha_appcast_url.empty());
+}
+
+TEST(RooServerConfigTest, ServerConfigJsonHasUnifiedShape) {
+  ServerLaunchConfig config = BuildLaunchConfig();
+  base::FilePath resources(FILE_PATH_LITERAL("resources"));
+
+  base::DictValue root = BuildServerConfigJson(config, resources);
+
+  const base::DictValue* ports = root.FindDict("ports");
+  ASSERT_NE(nullptr, ports);
+  ASSERT_TRUE(ports->FindInt("cdp").has_value());
+  EXPECT_EQ(9222, ports->FindInt("cdp").value());
+  ASSERT_TRUE(ports->FindInt("server").has_value());
+  EXPECT_EQ(9230, ports->FindInt("server").value());
+  ASSERT_TRUE(ports->FindInt("proxy").has_value());
+  EXPECT_EQ(9250, ports->FindInt("proxy").value());
+
+  const base::DictValue* directories = root.FindDict("directories");
+  ASSERT_NE(nullptr, directories);
+  ASSERT_NE(nullptr, directories->FindString("resources"));
+  EXPECT_EQ(resources.AsUTF8Unsafe(), *directories->FindString("resources"));
+  ASSERT_NE(nullptr, directories->FindString("execution"));
+  EXPECT_EQ(config.paths.execution.AsUTF8Unsafe(),
+            *directories->FindString("execution"));
+
+  const base::DictValue* flags = root.FindDict("flags");
+  ASSERT_NE(nullptr, flags);
+  ASSERT_TRUE(flags->FindBool("allow_remote_in_mcp").has_value());
+  EXPECT_TRUE(flags->FindBool("allow_remote_in_mcp").value());
+
+  const base::DictValue* instance = root.FindDict("instance");
+  ASSERT_NE(nullptr, instance);
+  ASSERT_NE(nullptr, instance->FindString("install_id"));
+  EXPECT_EQ("install-id", *instance->FindString("install_id"));
+  ASSERT_NE(nullptr, instance->FindString("roo_version"));
+  EXPECT_EQ("1.2.3", *instance->FindString("roo_version"));
+  ASSERT_NE(nullptr, instance->FindString("chromium_version"));
+  EXPECT_EQ("140.0.0.0", *instance->FindString("chromium_version"));
+}
+
+// The server reads every one of these keys; guard against dropping any.
+TEST(RooServerConfigTest, ServerConfigJsonIncludesSharedRuntimeKeys) {
+  ServerLaunchConfig config = BuildLaunchConfig();
+  base::FilePath resources(FILE_PATH_LITERAL("resources"));
+
+  base::DictValue root = BuildServerConfigJson(config, resources);
+
+  const base::DictValue* ports = root.FindDict("ports");
+  ASSERT_NE(nullptr, ports);
+  EXPECT_TRUE(ports->FindInt("proxy").has_value());
+
+  const base::DictValue* directories = root.FindDict("directories");
+  ASSERT_NE(nullptr, directories);
+  EXPECT_NE(nullptr, directories->FindString("execution"));
+
+  EXPECT_NE(nullptr, root.FindDict("flags"));
+  EXPECT_NE(nullptr, root.FindDict("instance"));
+}
+
+}  // namespace
+}  // namespace browseros
