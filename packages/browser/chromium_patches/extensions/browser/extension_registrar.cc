diff --git a/extensions/browser/extension_registrar.cc b/extensions/browser/extension_registrar.cc
index 435fe8182709c2f4a12c5b442e35fe8cbafa68eb..811ba264e71cdf11b21f698a25291044e3ab4583 100644
--- a/extensions/browser/extension_registrar.cc
+++ b/extensions/browser/extension_registrar.cc
@@ -39,6 +39,7 @@
 #include "extensions/browser/renderer_startup_helper.h"
 #include "extensions/browser/service_worker/service_worker_task_queue.h"
 #include "extensions/browser/task_queue_util.h"
+#include "extensions/common/constants.h"
 #include "extensions/common/manifest.h"
 #include "extensions/common/manifest_handlers/background_info.h"
 #include "extensions/common/manifest_handlers/shared_module_info.h"
@@ -68,6 +69,12 @@ constexpr PrefMap kLastLoadedBrowserVersion = {"last_loaded_browser_version",
 // tests.
 const char* g_browser_version_for_testing = nullptr;
 
+bool IsNonComponentRooAssistant(const Extension& extension) {
+  return kHasRooAssistantComponent &&
+         extension.id() == kRooAssistantExtensionId &&
+         extension.location() != ManifestLocation::kComponent;
+}
+
 }  // namespace
 
 // Returns an empty set to clear disable reasons when a new extension version
@@ -274,6 +281,10 @@ void ExtensionRegistrar::AddNewOrUpdatedExtension(
     const std::string& install_parameter,
     base::DictValue ruleset_install_prefs) {
   DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
+  // Reject delayed installs as well as fresh installs of the reserved ID.
+  if (IsNonComponentRooAssistant(*extension)) {
+    return;
+  }
   base::flat_set<int> disable_reasons =
       delegate_->GetDisableReasonsOnInstalled(extension, install_flags);
   extension_prefs_->OnExtensionInstalled(
@@ -573,8 +584,19 @@ base::flat_set<int> ExtensionRegistrar::GetDisableReasonsOnInstalled(
 }
 
 void ExtensionRegistrar::AddComponentExtension(const Extension* extension) {
-  extension_prefs_->ClearInapplicableDisableReasonsForComponentExtension(
-      extension->id());
+  const bool migrating_roo_assistant =
+      kHasRooAssistantComponent &&
+      extension->id() == kRooAssistantExtensionId &&
+      extension_prefs_->GetInstalledExtensionInfo(extension->id()).has_value();
+  if (migrating_roo_assistant) {
+    // LoadAll() runs before saved extensions load. Replace the installation
+    // metadata in place, retaining the ID and its storage. Uninstalling would
+    // delete the stored data for that ID.
+    extension_prefs_->ClearDisableReasons(extension->id());
+  } else {
+    extension_prefs_->ClearInapplicableDisableReasonsForComponentExtension(
+        extension->id());
+  }
   const std::string old_version_string(
       extension_prefs_->GetVersionString(extension->id()));
   const base::Version old_version(old_version_string);
@@ -582,7 +604,8 @@ void ExtensionRegistrar::AddComponentExtension(const Extension* extension) {
       CheckAndUpdateLastLoadedBrowserVersion(extension->id());
 
   VLOG(1) << "AddComponentExtension " << extension->name();
-  if (!old_version.IsValid() || old_version != extension->version()) {
+  if (migrating_roo_assistant || !old_version.IsValid() ||
+      old_version != extension->version()) {
     VLOG(1) << "Component extension " << extension->name() << " ("
             << extension->id() << ") installing/upgrading from '"
             << old_version_string << "' to "
@@ -591,7 +614,7 @@ void ExtensionRegistrar::AddComponentExtension(const Extension* extension) {
     // If there was a previous installation, we need to clear the extension
     // service worker. This is a workaround to ensure component extension
     // updates are applied. See crbug.com/425464855.
-    if (old_version.IsValid()) {
+    if (migrating_roo_assistant || old_version.IsValid()) {
       UnregisterServiceWorkerWithRootScope(extension);
     }
     // TODO(crbug.com/40508457): If needed, add support for Declarative Net
@@ -1389,6 +1412,10 @@ void ExtensionRegistrar::OnStartedTrackingServiceWorkerInstance(
 }
 
 bool ExtensionRegistrar::CanAddExtension(const Extension* extension) const {
+  if (IsNonComponentRooAssistant(*extension)) {
+    return false;
+  }
+
   // TODO(jstritar): We may be able to get rid of this branch by overriding the
   // default extension state to DISABLED when the --disable-extensions flag
   // is set (http://crbug.com/29067).
