diff --git a/chrome/browser/ui/views/tabs/common/tab_group_view_layout.cc b/chrome/browser/ui/views/tabs/common/tab_group_view_layout.cc
index c3035d48265230837c53239817aae210067a9ff4..b431ce0461889fc6459e732f1d27f26e47169e69 100644
--- a/chrome/browser/ui/views/tabs/common/tab_group_view_layout.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_group_view_layout.cc
@@ -7,6 +7,11 @@
 #include <algorithm>
 #include <vector>

+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_appearance_metrics.h"
+#include "chrome/browser/ui/views/frame/browser_view.h"
+#include "components/prefs/pref_service.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/ui/layout_constants.h"
 #include "chrome/browser/ui/tabs/tab_style.h"
 #include "chrome/browser/ui/views/tabs/common/split_tab_view.h"
@@ -67,8 +72,19 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
     const views::SizeBounds& size_bounds) const {
   views::ProposedLayout layouts;
   int width = 0;
-  int height = kGroupHeaderVerticalMargin;
   auto tab_strip_collapse_state = tab_group_view->GetTabStripCollapseState();
+  const auto* browser_view = tab_group_view->collection_node_
+      ? tab_group_view->collection_node_->GetController()->GetBrowserView()
+      : nullptr;
+  const auto* prefs = browser_view ? browser_view->GetProfile()->GetPrefs()
+                                   : nullptr;
+  const bool new_card =
+      tab_strip_collapse_state == tabs::VerticalTabStripCollapseState::kExpanded &&
+      browseros::UsesNewLook(prefs) &&
+      prefs->GetBoolean(browseros::prefs::kAppearanceGroupCards);
+  const int card_padding = new_card ? browseros::appearance::kGroupCardPadding : 0;
+  const int tab_gap = new_card ? 0 : kTabVerticalPadding;
+  int height = new_card ? card_padding : kGroupHeaderVerticalMargin;

   gfx::Rect header_bounds;
   gfx::Rect group_line_bounds;
@@ -84,20 +100,24 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
         GetLayoutConstant(LayoutConstant::kVerticalTabStripHorizontalPadding));
   }

+  if (new_card) {
+    header_bounds.set_x(card_padding);
+  }
   header_bounds.set_y(height);
-  header_bounds.set_height(kGroupHeaderHeight);
+  header_bounds.set_height(new_card ? browseros::appearance::kGroupTitleHeight
+                                    : kGroupHeaderHeight);
   // If width is bounded, the group header should respect the width constraints
   // and take up the available width excluding trailing horizontal padding.
   if (size_bounds.width().is_bounded()) {
-    header_bounds.set_width(size_bounds.width().value() - header_bounds.x());
+    header_bounds.set_width(size_bounds.width().value() - header_bounds.x() - card_padding);
   }

   layouts.child_layouts.emplace_back(
       tab_group_view->group_header_.get(),
       tab_group_view->group_header_->GetVisible(), header_bounds);

-  height +=
-      header_bounds.height() + kGroupHeaderVerticalMargin + kTabVerticalPadding;
+  height += header_bounds.height() +
+            (new_card ? 0 : kGroupHeaderVerticalMargin + kTabVerticalPadding);
   width = std::max(width, header_bounds.width());

   // If the tab strip is not collapsed then the group line is below and left
@@ -127,26 +147,28 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(

     // If the tab strip is not collapsed and not focused then the groups tabs
     // should be inset.
-    int child_x = 0;
+    int child_x = card_padding;
     if (tab_strip_collapse_state !=
         tabs::VerticalTabStripCollapseState::kExpanded) {
       child_x =
           GetLayoutConstant(LayoutConstant::kVerticalTabStripHorizontalPadding);
     } else if (!is_focused) {
-      child_x = TabGroupView::kTabLeadingPadding;
+      child_x = new_card
+                    ? card_padding + browseros::appearance::kGroupTabIndent
+                    : TabGroupView::kTabLeadingPadding;
     }
     bounds.set_x(child_x);
     // If width is bounded, child views should respect the width constraints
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
     group_line_bounds.set_height(height - group_line_bounds.y());
@@ -160,6 +182,8 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(

   // Add extra padding below the group if not collapsed.
   const bool is_group_collapsed = tab_group_view->IsCollapsed();
-  if (!is_group_collapsed) {
+  if (new_card) {
+    height += card_padding;
+  } else if (!is_group_collapsed) {
     height += kTabVerticalPadding;
   }
