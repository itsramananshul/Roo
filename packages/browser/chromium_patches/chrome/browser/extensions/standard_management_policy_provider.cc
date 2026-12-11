diff --git a/chrome/browser/extensions/standard_management_policy_provider.cc b/chrome/browser/extensions/standard_management_policy_provider.cc
index 9051353454d30a6d7411b69ce30e503b560a90c1..e9c280c83cf3116ed26da4fca019c183d9144b80 100644
--- a/chrome/browser/extensions/standard_management_policy_provider.cc
+++ b/chrome/browser/extensions/standard_management_policy_provider.cc
@@ -108,6 +108,17 @@ std::string
 bool StandardManagementPolicyProvider::UserMayLoad(
     const Extension* extension,
     std::u16string* error) const {
+  if (kHasRooAssistantComponent &&
+      extension->id() == kRooAssistantExtensionId) {
+    if (extension->location() == mojom::ManifestLocation::kComponent) {
+      return true;
+    }
+    if (error) {
+      *error = GetLoadErrorMessage(extension);
+    }
+    return false;
+  }
+
   if (Manifest::IsComponentLocation(extension->location())) {
     return true;
   }
