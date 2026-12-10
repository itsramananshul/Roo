diff --git a/chrome/browser/extensions/external_provider_impl_unittest.cc b/chrome/browser/extensions/external_provider_impl_unittest.cc
index 79df435d70f3f43b3b5adf6a7098ea6173fed1a8..2b54c7f713c19fa582358bfde6b3cdb6c74834bc 100644
--- a/chrome/browser/extensions/external_provider_impl_unittest.cc
+++ b/chrome/browser/extensions/external_provider_impl_unittest.cc
@@ -106,7 +106,7 @@ const char kExternalExtensionId[] = "ghpipljflpbfljcfjlhfbfcpoklobpji";
 const char kExternalExtensionCrxPath[] =
     "external\\ghpipljflpbfljcfjlhfbfcpoklobpji.crx";
 const wchar_t kExternalExtensionRegistryKey[] =
-    L"Software\\Google\\Chrome\\Extensions\\ghpipljflpbfljcfjlhfbfcpoklobpji";
+    L"Software\\Roo\\Extensions\\ghpipljflpbfljcfjlhfbfcpoklobpji";
 #endif
 
 class ExternalProviderImplTest : public ExtensionServiceTestBase {
