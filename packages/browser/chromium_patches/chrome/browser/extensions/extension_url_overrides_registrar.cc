diff --git a/chrome/browser/extensions/extension_url_overrides_registrar.cc b/chrome/browser/extensions/extension_url_overrides_registrar.cc
index 7762e0c775c22d8d21a160a744c0a95e8ef7bab8..399ddbfca056ba3cddefee958b993868700ba309 100644
--- a/chrome/browser/extensions/extension_url_overrides_registrar.cc
+++ b/chrome/browser/extensions/extension_url_overrides_registrar.cc
@@ -9,8 +9,10 @@
 #include "base/one_shot_event.h"
 #include "chrome/browser/extensions/extension_url_overrides.h"
 #include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_constants.h"
 #include "extensions/browser/extension_system.h"
 #include "extensions/buildflags/buildflags.h"
+#include "extensions/common/constants.h"
 
 static_assert(BUILDFLAG(ENABLE_EXTENSIONS_CORE));
 
@@ -34,6 +36,14 @@ void ExtensionUrlOverridesRegistrar::OnExtensionLoaded(
     const Extension* extension) {
   const URLOverrides::URLOverrideMap& overrides =
       URLOverrides::GetChromeURLOverrides(extension);
+  const bool is_roo_assistant =
+      extension->location() == mojom::ManifestLocation::kComponent &&
+      extension->id() == kRooAssistantExtensionId;
+  if (!overrides.empty() && !is_roo_assistant &&
+      !browseros::IsActiveBrowserOSExtension(extension->id())) {
+    return;
+  }
+
   ExtensionUrlOverrides::RegisterOrActivateChromeURLOverrides(
       Profile::FromBrowserContext(browser_context), overrides);
   if (!overrides.empty()) {
