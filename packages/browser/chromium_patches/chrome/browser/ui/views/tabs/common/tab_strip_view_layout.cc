diff --git a/chrome/browser/ui/views/tabs/common/tab_strip_view_layout.cc b/chrome/browser/ui/views/tabs/common/tab_strip_view_layout.cc
index cd90578d557592c9d155f8ea1bf50bba412ee85a..5e7e72fc991b13a2116b5aae930c56fcbd85e91d 100644
--- a/chrome/browser/ui/views/tabs/common/tab_strip_view_layout.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_strip_view_layout.cc
@@ -7,6 +7,11 @@
 #include <algorithm>

 #include "base/logging.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_appearance_metrics.h"
+#include "chrome/browser/ui/views/frame/browser_view.h"
+#include "components/prefs/pref_service.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/ui/layout_constants.h"
 #include "chrome/browser/ui/tabs/tab_style.h"
 #include "chrome/browser/ui/views/tabs/common/pinned_tab_container_view.h"
@@ -224,10 +229,17 @@ views::ProposedLayout TabStripViewLayout::CalculateVerticalLayout(
     return layouts;
   }

+  const auto* browser_view = tab_strip_view->collection_node_
+      ? tab_strip_view->collection_node_->GetController()->GetBrowserView()
+      : nullptr;
+  const bool new_rail = !is_collapsed && browseros::UsesNewLook(
+      browser_view ? browser_view->GetProfile()->GetPrefs() : nullptr);
   const int region_horizontal_padding =
-      GetLayoutConstant(LayoutConstant::kVerticalTabStripHorizontalPadding);
-
-  const int region_vertical_padding = GetLayoutConstant(
-      LayoutConstant::kVerticalTabStripCollapsedVerticalPadding);
+      new_rail ? browseros::appearance::kRailHorizontalPadding
+               : GetLayoutConstant(LayoutConstant::kVerticalTabStripHorizontalPadding);
+  const int region_vertical_padding =
+      new_rail ? browseros::appearance::kPinnedGridBottomMargin
+               : GetLayoutConstant(
+                     LayoutConstant::kVerticalTabStripCollapsedVerticalPadding);

   int y = 0;
