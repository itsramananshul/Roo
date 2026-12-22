diff --git a/chrome/browser/ui/views/tabs/common/tab_group_view.cc b/chrome/browser/ui/views/tabs/common/tab_group_view.cc
index cb782286eeb7b21a3c8d791d11285e01b5e65843..30cc181e0226e3b091370371a668d9b57e90a785 100644
--- a/chrome/browser/ui/views/tabs/common/tab_group_view.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_group_view.cc
@@ -4,7 +4,12 @@

 #include "chrome/browser/ui/views/tabs/common/tab_group_view.h"

+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_features.h"
+#include "chrome/browser/ui/color/chrome_color_id.h"
+#include "components/prefs/pref_service.h"
+#include "ui/views/background.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
 #include "chrome/browser/ui/tabs/tab_enums.h"
 #include "chrome/browser/ui/tabs/tab_group_data.h"
@@ -316,6 +321,20 @@ void TabGroupView::OnDataChanged() {
   const tabs::TabGroupData& tab_group_data =
       tab_group_data_observer_->tab_group_data();
   tab_group_visual_data_ = tab_group_data.visual_data;
+  if (orientation_ == TabStripOrientation::kVertical) {
+    const auto* browser_view =
+        collection_node_->GetController()->GetBrowserView();
+    const auto* prefs = browser_view ? browser_view->GetProfile()->GetPrefs()
+                                     : nullptr;
+    const bool use_card = browseros::UsesNewLook(prefs) &&
+        prefs->GetBoolean(browseros::prefs::kAppearanceGroupCards);
+    group_header_->SetUsesRooCard(use_card);
+    SetBackground(use_card
+                      ? views::CreateRoundedRectBackground(
+                            kColorRooGroupCard, 10)
+                      : nullptr);
+  }
+
   group_header_->OnDataChanged(tab_group_data);

   // If the tab group is not collapsed update child visibility immediately. This
