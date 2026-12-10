diff --git a/chrome/browser/extensions/external_registry_loader_win.cc b/chrome/browser/extensions/external_registry_loader_win.cc
index 134e3e86d03fc164796ffe26dd56e31a6fcdc835..f4718a067eaf2a0cc0c96870ee8e2869db76c12a 100644
--- a/chrome/browser/extensions/external_registry_loader_win.cc
+++ b/chrome/browser/extensions/external_registry_loader_win.cc
@@ -35,7 +35,7 @@ using content::BrowserThread;
 namespace {
 
 // The Registry subkey that contains information about external extensions.
-const wchar_t kRegistryExtensions[] = L"Software\\Google\\Chrome\\Extensions";
+const wchar_t kRegistryExtensions[] = L"Software\\Roo\\Extensions";
 
 // Registry value of the key that defines the installation parameter.
 const wchar_t kRegistryExtensionInstallParam[] = L"install_parameter";
