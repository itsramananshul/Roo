diff --git a/chrome/browser/ui/views/tabs/common/tab_group_view_layout.cc b/chrome/browser/ui/views/tabs/common/tab_group_view_layout.cc
index c3035d48265230837c53239817aae210067a9ff4..dd9bbb14ea24949cbc307cd27b41fd8957bb2f3b 100644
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
@@ -68,6 +73,17 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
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
@@ -85,10 +101,14 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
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

@@ -97,6 +117,6 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
       tab_group_view->group_header_->GetVisible(), header_bounds);

-  height +=
-      header_bounds.height() + kGroupHeaderVerticalMargin + kTabVerticalPadding;
+  height += header_bounds.height() +
+            (new_card ? 0 : kGroupHeaderVerticalMargin + kTabVerticalPadding);
   width = std::max(width, header_bounds.width());

@@ -128,5 +148,5 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
     // If the tab strip is not collapsed and not focused then the groups tabs
     // should be inset.
-    int child_x = 0;
+    int child_x = card_padding;
     if (tab_strip_collapse_state !=
         tabs::VerticalTabStripCollapseState::kExpanded) {
@@ -134,5 +154,7 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
           GetLayoutConstant(LayoutConstant::kVerticalTabStripHorizontalPadding);
     } else if (!is_focused) {
-      child_x = TabGroupView::kTabLeadingPadding;
+      child_x = new_card
+                    ? card_padding + browseros::appearance::kGroupTabIndent
+                    : TabGroupView::kTabLeadingPadding;
     }
     bounds.set_x(child_x);
@@ -140,12 +162,12 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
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
@@ -153,5 +175,5 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
   }
   const bool show_group_line =
-      !tab_group_view->IsGroupFocused() && !tab_group_view->is_collapsed();
+      !new_card && !tab_group_view->IsGroupFocused() && !tab_group_view->is_collapsed();
   if (tab_group_view->group_line_) {
     layouts.child_layouts.emplace_back(tab_group_view->group_line_.get(),
@@ -161,5 +183,7 @@ views::ProposedLayout TabGroupViewLayout::CalculateVerticalLayout(
   // Add extra padding below the group if not collapsed.
   const bool is_group_collapsed = tab_group_view->IsCollapsed();
-  if (!is_group_collapsed) {
+  if (new_card) {
+    height += card_padding;
+  } else if (!is_group_collapsed) {
     height += kTabVerticalPadding;
   }
