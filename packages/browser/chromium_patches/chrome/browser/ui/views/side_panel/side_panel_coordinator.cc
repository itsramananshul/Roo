diff --git a/chrome/browser/ui/views/side_panel/side_panel_coordinator.cc b/chrome/browser/ui/views/side_panel/side_panel_coordinator.cc
index f65b51ef5ea4c5338bd83224826dbc5eaf6174a0..85aacb50dff8f1ad997f0cdb516acd81ab6a82a3 100644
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
@@ -39,6 +40,7 @@
 #include "components/feature_engagement/public/event_constants.h"
 #include "components/feature_engagement/public/feature_constants.h"
 #include "ui/base/unowned_user_data/scoped_unowned_user_data.h"
+#include "ui/views/background.h"
 #include "ui/views/view.h"
 
 DEFINE_USER_DATA(SidePanelCoordinator);
@@ -275,9 +277,14 @@ void SidePanelCoordinator::PopulateSidePanel(
   side_panel->UpdateHorizontalAlignment(entry->key().id());
 
   if (entry->should_show_header()) {
-    side_panel->AddHeaderView(std::make_unique<SidePanelHeader>(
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
@@ -345,9 +352,8 @@ void SidePanelCoordinator::PopulateSidePanel(
   entry->OnEntryShown();
   if (previous_entry) {
     previous_entry->OnEntryHidden();
-  } else {
-    content->RequestFocus();
   }
+  content->RequestFocus();
 
   side_panel->UpdateWidthOnEntryChanged();
 
