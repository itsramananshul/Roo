diff --git a/chrome/browser/extensions/api/side_panel/side_panel_api.cc b/chrome/browser/extensions/api/side_panel/side_panel_api.cc
index 99e9cc39ad41e6cd7e85d8dc5340500628f7df86..ed5ca63395729848e7a0f1b39e7a0f2e10ed17a2 100644
--- a/chrome/browser/extensions/api/side_panel/side_panel_api.cc
+++ b/chrome/browser/extensions/api/side_panel/side_panel_api.cc
@@ -12,6 +12,7 @@
 #include "chrome/browser/extensions/chrome_extension_function_details.h"
 #include "chrome/browser/extensions/extension_tab_util.h"
 #include "chrome/common/extensions/api/side_panel.h"
+#include "extensions/common/constants.h"
 
 namespace extensions {
 
@@ -73,7 +74,8 @@ ExtensionFunction::ResponseAction SidePanelOpenFunction::RunFunction() {
   EXTENSION_FUNCTION_VALIDATE(extension());
 
   // `sidePanel.open()` requires a user gesture.
-  if (!user_gesture()) {
+  // Roo Assistant is part of the browser and may open its panel on its own.
+  if (!user_gesture() && extension()->id() != kRooAssistantExtensionId) {
     return RespondNow(
         Error("`sidePanel.open()` may only be called in "
               "response to a user gesture."));
@@ -168,4 +170,63 @@ ExtensionFunction::ResponseAction SidePanelCloseFunction::RunFunction() {
   return RespondNow(NoArguments());
 }
 
+ExtensionFunction::ResponseAction
+SidePanelRooToggleFunction::RunFunction() {
+  EXTENSION_FUNCTION_VALIDATE(extension());
+
+  std::optional<api::side_panel::RooToggle::Params> params =
+      api::side_panel::RooToggle::Params::Create(args());
+  EXTENSION_FUNCTION_VALIDATE(params);
+
+  // Convert optional open parameter.
+  std::optional<bool> desired_state = std::nullopt;
+  if (params->options.open.has_value()) {
+    desired_state = params->options.open.value();
+  }
+
+  // As in `sidePanel.open()`. Closing needs no gesture, as in
+  // `sidePanel.close()`.
+  if (desired_state.value_or(true) && !user_gesture() &&
+      extension()->id() != kRooAssistantExtensionId) {
+    return RespondNow(
+        Error("`sidePanel.rooToggle()` may only open the panel in "
+              "response to a user gesture."));
+  }
+
+  SidePanelService* service = GetService();
+  base::expected<bool, std::string> toggle_result =
+      service->RooToggleSidePanelForTab(
+          *extension(), browser_context(), params->options.tab_id,
+          include_incognito_information(), desired_state);
+
+  if (!toggle_result.has_value()) {
+    return RespondNow(Error(std::move(toggle_result.error())));
+  }
+
+  api::side_panel::RooToggleResult result;
+  result.opened = toggle_result.value();
+  return RespondNow(WithArguments(result.ToValue()));
+}
+
+ExtensionFunction::ResponseAction
+SidePanelRooIsOpenFunction::RunFunction() {
+  EXTENSION_FUNCTION_VALIDATE(extension());
+
+  std::optional<api::side_panel::RooIsOpen::Params> params =
+      api::side_panel::RooIsOpen::Params::Create(args());
+  EXTENSION_FUNCTION_VALIDATE(params);
+
+  SidePanelService* service = GetService();
+  base::expected<bool, std::string> is_open_result =
+      service->BrowserosIsSidePanelOpenForTab(
+          *extension(), browser_context(), params->options.tab_id,
+          include_incognito_information());
+
+  if (!is_open_result.has_value()) {
+    return RespondNow(Error(std::move(is_open_result.error())));
+  }
+
+  return RespondNow(WithArguments(is_open_result.value()));
+}
+
 }  // namespace extensions
