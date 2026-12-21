diff --git a/chrome/browser/ui/views/side_panel/side_panel_coordinator.cc b/chrome/browser/ui/views/side_panel/side_panel_coordinator.cc
index f65b51ef5ea4c5338bd83224826dbc5eaf6174a0..e97dd7efc0295e0678b1b883d64acf1dc16f3a1f 100644
--- a/chrome/browser/ui/views/side_panel/side_panel_coordinator.cc
+++ b/chrome/browser/ui/views/side_panel/side_panel_coordinator.cc
@@ -16,6 +16,7 @@
 #include "chrome/browser/ui/browser_element_identifiers.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_features.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
+#include "chrome/browser/ui/color/chrome_color_id.h"
 #include "chrome/browser/ui/side_panel/side_panel_entry_id.h"
 #include "chrome/browser/ui/side_panel/side_panel_entry_key.h"
 #include "chrome/browser/ui/side_panel/side_panel_entry_waiter.h"
@@ -30,6 +31,8 @@
 #include "chrome/browser/ui/views/interaction/browser_elements_views.h"
 #include "chrome/browser/ui/views/side_panel/side_panel.h"
 #include "chrome/browser/ui/views/side_panel/side_panel_header.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/ui/views/side_panel/side_panel_header_controller.h"
 #include "chrome/browser/ui/views/side_panel/side_panel_helper.h"
 #include "chrome/browser/ui/views/side_panel/side_panel_toolbar_pinning_controller.h"
@@ -39,6 +42,8 @@
 #include "components/feature_engagement/public/event_constants.h"
 #include "components/feature_engagement/public/feature_constants.h"
 #include "ui/base/unowned_user_data/scoped_unowned_user_data.h"
+#include "extensions/common/constants.h"
+#include "ui/views/background.h"
 #include "ui/views/view.h"

 DEFINE_USER_DATA(SidePanelCoordinator);
@@ -274,10 +279,19 @@ void SidePanelCoordinator::PopulateSidePanel(

   side_panel->UpdateHorizontalAlignment(entry->key().id());

-  if (entry->should_show_header()) {
-    side_panel->AddHeaderView(std::make_unique<SidePanelHeader>(
+  const bool has_roo_header =
+      browseros::UsesNewLook(browser_->GetProfile()->GetPrefs()) &&
+      (entry->key().id() == SidePanelEntryId::kThirdPartyLlm ||
+       entry->key().extension_id() == extensions::kRooAssistantExtensionId);
+  if (entry->should_show_header() && !has_roo_header) {
+    auto header = std::make_unique<SidePanelHeader>(
         std::make_unique<SidePanelHeaderController>(
-            &*browser_, side_panel_toolbar_pinning_controller_.get(), entry)));
+            &*browser_, side_panel_toolbar_pinning_controller_.get(), entry));
+    if (entry->key().id() == SidePanelEntryId::kThirdPartyLlm) {
+      header->SetBackground(
+          views::CreateSolidBackground(kColorRooAiChatBackground));
+    }
+    side_panel->AddHeaderView(std::move(header));
   } else {
     side_panel->RemoveHeaderView();
   }
@@ -345,7 +359,11 @@ void SidePanelCoordinator::PopulateSidePanel(
   entry->OnEntryShown();
   if (previous_entry) {
     previous_entry->OnEntryHidden();
-  } else {
+  }
+  // Switching tabs swaps the panel's entry but must not pull focus away from
+  // the newly active tab.
+  if (!previous_entry || !open_trigger.has_value() ||
+      open_trigger.value() != SidePanelOpenTrigger::kTabChanged) {
     content->RequestFocus();
   }

