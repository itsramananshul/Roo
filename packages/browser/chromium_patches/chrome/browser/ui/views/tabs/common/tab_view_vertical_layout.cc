diff --git a/chrome/browser/ui/views/tabs/common/tab_view_vertical_layout.cc b/chrome/browser/ui/views/tabs/common/tab_view_vertical_layout.cc
index 6641560e2f254670b98975cfd02c81c3ed5ceea7..e3495782ca77acdcf0ac40e1aa5f73714da5f4d5 100644
--- a/chrome/browser/ui/views/tabs/common/tab_view_vertical_layout.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_view_vertical_layout.cc
@@ -5,6 +5,12 @@
 #include "chrome/browser/ui/views/tabs/common/tab_view_vertical_layout.h"

 #include "chrome/browser/glic/browser_ui/tab_underline_view.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_appearance_metrics.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
+#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
+#include "components/prefs/pref_service.h"
+#include "components/tabs/public/tab_interface.h"
 #include "chrome/browser/ui/layout_constants.h"
 #include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
 #include "chrome/browser/ui/views/tabs/common/tab_view.h"
@@ -48,8 +54,19 @@ views::ProposedLayout TabViewVerticalLayout::CalculateProposedLayout(
     const views::SizeBounds& size_bounds) const {
   const int width = size_bounds.width().value_or(
       VerticalTabStripRegionView::kUncollapsedMaxWidth);
-  const int height = GetLayoutConstant(
+  const auto* tab = TabView().GetTabInterface();
+  const auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
+  const auto* prefs = browser ? browser->GetProfile()->GetPrefs() : nullptr;
+  const bool new_rail = !TabView().collapsed_ && browseros::UsesNewLook(prefs);
+  const bool pinned_tile = TabView().pinned_ && new_rail &&
+      prefs->GetBoolean(browseros::prefs::kAppearancePinnedTiles);
+  int height = GetLayoutConstant(
       TabView().pinned_ ? LayoutConstant::kVerticalTabPinnedHeight
                         : LayoutConstant::kVerticalTabHeight);
+  if (pinned_tile) {
+    height = browseros::appearance::kPinnedTileHeight;
+  } else if (new_rail && !TabView().pinned_) {
+    height = browseros::appearance::kTabRowHeight;
+  }
   views::ProposedLayout layouts;
   layouts.host_size = gfx::Size(width, height);
