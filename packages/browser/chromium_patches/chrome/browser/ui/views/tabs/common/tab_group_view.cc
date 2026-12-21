diff --git a/chrome/browser/ui/views/tabs/common/tab_group_view.cc b/chrome/browser/ui/views/tabs/common/tab_group_view.cc
index cb782286eeb7b21a3c8d791d11285e01b5e65843..a5a510e1f9d8c39fc8e7cb0a450aef9edc904532 100644
--- a/chrome/browser/ui/views/tabs/common/tab_group_view.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_group_view.cc
@@ -5,5 +5,10 @@
 #include "chrome/browser/ui/views/tabs/common/tab_group_view.h"
 
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_features.h"
+#include "chrome/browser/ui/color/chrome_color_id.h"
+#include "components/prefs/pref_service.h"
+#include "ui/views/background.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
 #include "chrome/browser/ui/tabs/tab_enums.h"
@@ -317,4 +322,13 @@ void TabGroupView::OnDataChanged() {
       tab_group_data_observer_->tab_group_data();
   tab_group_visual_data_ = tab_group_data.visual_data;
+  if (orientation_ == TabStripOrientation::kVertical) {
+    const auto* browser_view =
+        collection_node_->GetController()->GetBrowserView();
+    const auto* prefs = browser_view ? browser_view->GetProfile()->GetPrefs()
+                                     : nullptr;
+    group_header_->SetUsesRooCard(browseros::UsesNewLook(prefs));
+    SetBackground(nullptr);
+  }
+
   group_header_->OnDataChanged(tab_group_data);
 
