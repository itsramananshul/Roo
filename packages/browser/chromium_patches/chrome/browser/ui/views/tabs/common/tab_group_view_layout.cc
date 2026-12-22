diff --git a/chrome/browser/ui/views/tabs/common/tab_group_view_layout.cc b/chrome/browser/ui/views/tabs/common/tab_group_view_layout.cc
index c3035d48265230837c53239817aae210067a9ff4..14f9f58117b37fc0b8aad9a34097acfba7091551 100644
--- a/chrome/browser/ui/views/tabs/common/tab_group_view_layout.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_group_view_layout.cc
@@ -8,4 +8,9 @@
 #include <vector>
 
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_appearance_metrics.h"
+#include "chrome/browser/ui/views/frame/browser_view.h"
+#include "components/prefs/pref_service.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/ui/layout_constants.h"
 #include "chrome/browser/ui/tabs/tab_style.h"
@@ -68,6 +73,16 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
   views::ProposedLayout layouts;
   int width = 0;
-  int height = kGroupHeaderVerticalMargin;
   auto tab_strip_collapse_state = tab_group_view->GetTabStripCollapseState();
+  const auto* browser_view = tab_group_view->collection_node_
+      ? tab_group_view->collection_node_->GetController()->GetBrowserView()
+      : nullptr;
+  const auto* prefs = browser_view ? browser_view->GetProfile()->GetPrefs()
+                                   : nullptr;
+  const bool new_rail =
+      tab_strip_collapse_state == tabs::VerticalTabStripCollapseState::kExpanded &&
+      browseros::UsesNewLook(prefs);
+  const int card_padding = 0;
+  const int tab_gap = new_rail ? 0 : kTabVerticalPadding;
+  int height = new_rail ? 0 : kGroupHeaderVerticalMargin;
 
   gfx::Rect header_bounds;
@@ -85,10 +100,14 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
   }
 
+  if (new_rail) {
+    header_bounds.set_x(0);
+  }
   header_bounds.set_y(height);
-  header_bounds.set_height(kGroupHeaderHeight);
+  header_bounds.set_height(new_rail ? browseros::appearance::kGroupTitleHeight
+                                    : kGroupHeaderHeight);
   // If width is bounded, the group header should respect the width constraints
   // and take up the available width excluding trailing horizontal padding.
   if (size_bounds.width().is_bounded()) {
-    header_bounds.set_width(size_bounds.width().value() - header_bounds.x());
+    header_bounds.set_width(size_bounds.width().value() - header_bounds.x() - card_padding);
   }
 
@@ -97,6 +116,6 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
       tab_group_view->group_header_->GetVisible(), header_bounds);
 
-  height +=
-      header_bounds.height() + kGroupHeaderVerticalMargin + kTabVerticalPadding;
+  height += header_bounds.height() +
+            (new_rail ? 0 : kGroupHeaderVerticalMargin + kTabVerticalPadding);
   width = std::max(width, header_bounds.width());
 
@@ -128,10 +147,10 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
     // If the tab strip is not collapsed and not focused then the groups tabs
     // should be inset.
-    int child_x = 0;
+    int child_x = card_padding;
     if (tab_strip_collapse_state !=
         tabs::VerticalTabStripCollapseState::kExpanded) {
       child_x =
           GetLayoutConstant(LayoutConstant::kVerticalTabStripHorizontalPadding);
-    } else if (!is_focused) {
+    } else if (!is_focused && !new_rail) {
       child_x = TabGroupView::kTabLeadingPadding;
     }
@@ -140,12 +159,12 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
     // and take up the available width excluding trailing horizontal padding.
     if (size_bounds.width().is_bounded()) {
-      bounds.set_width(size_bounds.width().value() - bounds.x());
+      bounds.set_width(size_bounds.width().value() - bounds.x() - card_padding);
     }
     layouts.child_layouts.emplace_back(child, child->GetVisible(), bounds);
-    height += bounds.height() + kTabVerticalPadding;
+    height += bounds.height() + tab_gap;
     width = std::max(width, bounds.width());
   }
   // Remove excess padding.
-  height -= kTabVerticalPadding;
+  height -= tab_gap;
 
   if (!children.empty()) {
@@ -153,5 +172,5 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
   }
   const bool show_group_line =
-      !tab_group_view->IsGroupFocused() && !tab_group_view->is_collapsed();
+      !new_rail && !tab_group_view->IsGroupFocused() && !tab_group_view->is_collapsed();
   if (tab_group_view->group_line_) {
     layouts.child_layouts.emplace_back(tab_group_view->group_line_.get(),
@@ -161,5 +180,5 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
   // Add extra padding below the group if not collapsed.
   const bool is_group_collapsed = tab_group_view->IsCollapsed();
-  if (!is_group_collapsed) {
+  if (!is_group_collapsed && !new_rail) {
     height += kTabVerticalPadding;
   }
