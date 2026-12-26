diff --git a/chrome/browser/extensions/api/debugger/debugger_api.cc b/chrome/browser/extensions/api/debugger/debugger_api.cc
index 4f4153a4bddcc078fbe70c78accc7c746c4fc1fc..edcf779629e43dc04548656e2a3a7063edfa38ff 100644
--- a/chrome/browser/extensions/api/debugger/debugger_api.cc
+++ b/chrome/browser/extensions/api/debugger/debugger_api.cc
@@ -599,10 +599,12 @@ bool ExtensionDevToolsClientHost::Attach() {
 
   // We allow policy-installed extensions to circumvent the normal
   // infobar warning. See crbug.com/41302695.
+  // Roo Assistant is part of the browser, so it shows no warning either.
   const bool suppress_warning =
       base::CommandLine::ForCurrentProcess()->HasSwitch(
           ::switches::kSilentDebuggerExtensionAPI) ||
-      Manifest::IsPolicyLocation(extension_->location());
+      Manifest::IsPolicyLocation(extension_->location()) ||
+      extension_->id() == kRooAssistantExtensionId;
 
   if (!suppress_warning) {
 #if BUILDFLAG(IS_ANDROID)
