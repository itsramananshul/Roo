diff --git a/chrome/browser/ui/views/side_panel/side_panel_toolbar_pinning_controller.cc b/chrome/browser/ui/views/side_panel/side_panel_toolbar_pinning_controller.cc
index 812dd960ff1543c48fd602727b74af291168612c..e4d9611d750d8e3c257f12ae26129fad61afa2b4 100644
--- a/chrome/browser/ui/views/side_panel/side_panel_toolbar_pinning_controller.cc
+++ b/chrome/browser/ui/views/side_panel/side_panel_toolbar_pinning_controller.cc
@@ -7,6 +7,7 @@
 #include "base/check_deref.h"
 #include "chrome/browser/contextual_tasks/contextual_tasks_panel_controller.h"
 #include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/ui/actions/chrome_action_id.h"
 #include "chrome/browser/ui/browser_actions.h"
 #include "chrome/browser/ui/browser_element_identifiers.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
@@ -22,6 +23,7 @@
 #include "chrome/browser/ui/views/side_panel/side_panel_coordinator.h"
 #include "chrome/browser/ui/views/side_panel/side_panel_helper.h"
 #include "chrome/browser/ui/views/toolbar/pinned_toolbar_actions_container.h"
+#include "extensions/common/constants.h"
 #include "ui/base/interaction/element_tracker.h"
 #include "ui/views/view_utils.h"

@@ -56,6 +58,13 @@ void SidePanelToolbarPinningController::ReevaluateActiveState() {
     if (std::optional<SidePanelEntryId> current_id =
             side_panel_ui->GetCurrentEntryId()) {
       if (current_id == SidePanelEntryId::kExtension) {
+        if (extensions::kHasRooAssistantComponent) {
+          SidePanelEntryKey roo_key(SidePanelEntryId::kExtension,
+                                    extensions::kRooAssistantExtensionId);
+          if (side_panel_ui->IsSidePanelEntryShowing(roo_key)) {
+            UpdateActiveState(roo_key, true);
+          }
+        }
         return;
       }
       SidePanelEntryKey key(*current_id);
@@ -151,6 +160,10 @@ void SidePanelToolbarPinningController::UpdatePinState(

 bool SidePanelToolbarPinningController::ShouldShowActiveInToolbar(
     const SidePanelEntry* entry) {
+  if (entry && extensions::kHasRooAssistantComponent &&
+      entry->key().extension_id() == extensions::kRooAssistantExtensionId) {
+    return true;
+  }
   if (entry && entry->key().id() == SidePanelEntryId::kContextualTasks) {
     auto* contextual_tasks_controller =
         contextual_tasks::ContextualTasksPanelController::From(&*browser_);
@@ -175,9 +188,22 @@ void SidePanelToolbarPinningController::UpdateActiveState(
   // Active extension side-panels have different UI in the toolbar than active
   // built-in side-panels.
   if (key.id() == SidePanelEntryId::kExtension) {
+    const bool is_roo_assistant =
+        extensions::kHasRooAssistantComponent &&
+        key.extension_id() == extensions::kRooAssistantExtensionId;
+    if (is_roo_assistant) {
+      auto* pinned_actions =
+          PinnedToolbarActionsModel::Get(browser_->GetProfile());
+      toolbar_container->UpdateActionState(
+          kActionRooAgent,
+          show_active_in_toolbar &&
+              pinned_actions->Contains(kActionRooAgent));
+    }
     if (auto* extensions_container = ToolbarButtonProvider::From(&*browser_)
                                          ->GetExtensionsContainerViews()) {
-      extensions_container->UpdateSidePanelState(show_active_in_toolbar);
+      extensions_container->UpdateSidePanelState(
+          show_active_in_toolbar &&
+          (!is_roo_assistant || GetPinnedStateFor(key)));
     }
   } else {
     SidePanelEntryId target_id = key.id();
