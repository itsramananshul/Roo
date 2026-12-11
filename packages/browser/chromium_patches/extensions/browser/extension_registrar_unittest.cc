diff --git a/extensions/browser/extension_registrar_unittest.cc b/extensions/browser/extension_registrar_unittest.cc
index d102e0ddd2ed40a04c8c69fe127d4d17a8ebcdcb..c7c00b2368626aecc65f9f61943a14abcf53d755 100644
--- a/extensions/browser/extension_registrar_unittest.cc
+++ b/extensions/browser/extension_registrar_unittest.cc
@@ -581,6 +581,64 @@ TEST_F(ExtensionRegistrarTest, AddAndRemoveComponentExtension) {
   ExpectInSet(ExtensionRegistry::NONE);
 }
 
+#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN)
+TEST_F(ExtensionRegistrarTest, MigrateRooAssistantInPlace) {
+  for (auto location : {mojom::ManifestLocation::kUnpacked,
+                        mojom::ManifestLocation::kCommandLine}) {
+    SCOPED_TRACE(static_cast<int>(location));
+    auto* prefs = ExtensionPrefs::Get(browser_context());
+    const auto previous =
+        ExtensionBuilder("Roo Assistant")
+            .SetID(kRooAssistantExtensionId)
+            .SetVersion("0.0.182")
+            .SetLocation(mojom::ManifestLocation::kInternal)
+            .SetPath(browser_context()->GetPath().AppendASCII("old"))
+            .Build();
+    // Model an older installation, including a cached version so this also
+    // covers a same-version handover.
+    prefs->OnExtensionInstalled(previous.get(), {}, syncer::StringOrdinal(),
+                                /*install_parameter=*/{});
+    prefs->SetInstallLocation(previous->id(), location);
+    prefs->AddDisableReason(
+        previous->id(),
+        disable_reason::DISABLE_UNSUPPORTED_DEVELOPER_EXTENSION);
+    prefs->AddDisableReason(previous->id(), disable_reason::DISABLE_RELOAD);
+    prefs->SetAllowFileAccess(previous->id(), true);
+
+    const auto component =
+        ExtensionBuilder("Roo Assistant")
+            .SetID(kRooAssistantExtensionId)
+            .SetVersion("0.0.182")
+            .SetLocation(mojom::ManifestLocation::kComponent)
+            .SetPath(browser_context()->GetPath().AppendASCII("roo_assistant"))
+            .Build();
+    EXPECT_CALL(*delegate(), PostActivateExtension(component));
+    EXPECT_CALL(*delegate(), PreUninstallExtension(_)).Times(0);
+    EXPECT_CALL(*delegate(), PostUninstallExtension(_, _)).Times(0);
+
+    registrar()->AddComponentExtension(component.get());
+
+    auto record = prefs->GetInstalledExtensionInfo(
+        component->id(), /*include_component_extensions=*/true);
+    ASSERT_TRUE(record);
+    EXPECT_EQ(record->extension_location, mojom::ManifestLocation::kComponent);
+    EXPECT_EQ(record->extension_path, component->path());
+    EXPECT_FALSE(prefs->GetInstalledExtensionInfo(component->id()));
+    EXPECT_TRUE(prefs->GetDisableReasons(component->id()).empty());
+    EXPECT_TRUE(prefs->AllowFileAccess(component->id()));
+    EXPECT_EQ(ExtensionRegistry::Get(browser_context())
+                  ->enabled_extensions()
+                  .GetByID(component->id()),
+              component.get());
+
+    EXPECT_CALL(*delegate(), PostDeactivateExtension(component));
+    registrar()->RemoveExtension(component->id(),
+                                 UnloadedExtensionReason::UPDATE);
+    VerifyMock();
+  }
+}
+#endif  // BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN)
+
 TEST_F(ExtensionRegistrarTest, Enabledness) {
   base::FilePath install_dir =
       browser_context()->GetPath().AppendASCII(kInstallDirectoryName);
