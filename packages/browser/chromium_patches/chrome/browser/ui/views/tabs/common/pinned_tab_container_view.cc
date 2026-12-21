diff --git a/chrome/browser/ui/views/tabs/common/pinned_tab_container_view.cc b/chrome/browser/ui/views/tabs/common/pinned_tab_container_view.cc
index 4c53686233f550e3ced7fdf4a75c85301fea17a9..2b9ad1d9dbd82ee943dc7996995cfe24621ddebb 100644
--- a/chrome/browser/ui/views/tabs/common/pinned_tab_container_view.cc
+++ b/chrome/browser/ui/views/tabs/common/pinned_tab_container_view.cc
@@ -5,6 +5,11 @@
 #include "chrome/browser/ui/views/tabs/common/pinned_tab_container_view.h"

 #include "base/i18n/rtl.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_appearance_metrics.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
+#include "chrome/browser/ui/views/frame/browser_view.h"
+#include "components/prefs/pref_service.h"
 #include "chrome/browser/ui/layout_constants.h"
 #include "chrome/browser/ui/tabs/features.h"
 #include "chrome/browser/ui/tabs/tab_style.h"
@@ -390,6 +395,11 @@ views::ProposedLayout PinnedTabContainerView::CalculateVerticalLayout(
   }

   // Child width will be uniform and match the largest child's width.
+  const auto* browser_view = collection_node_->GetController()->GetBrowserView();
+  const auto* prefs = browser_view ? browser_view->GetProfile()->GetPrefs()
+                                   : nullptr;
+  const bool use_tiles = browseros::UsesNewLook(prefs) &&
+      prefs->GetBoolean(browseros::prefs::kAppearancePinnedTiles);
   bool contains_split = false;
   for (const auto& i : collection_node_->children()) {
     if (i->type() == TabCollectionNode::Type::SPLIT) {
@@ -399,6 +409,10 @@ views::ProposedLayout PinnedTabContainerView::CalculateVerticalLayout(
   int child_width = GetLayoutConstant(LayoutConstant::kVerticalTabMinWidth) *
                     (contains_split ? 2 : 1);

+  const int tile_gap = use_tiles &&
+          GetTabStripCollapseState() == tabs::VerticalTabStripCollapseState::kExpanded
+      ? browseros::appearance::kPinnedTileGap
+      : kTabPadding;
   // If the width is bounded, calculate how many children can fit on a row.
   // Since all children are allocated the same width this will be the same for
   // every row.
@@ -409,7 +423,9 @@ views::ProposedLayout PinnedTabContainerView::CalculateVerticalLayout(
     // including collapsing state.
     int available_width =
         size_bounds.width().value() -
-        GetLayoutConstant(LayoutConstant::kVerticalTabStripHorizontalPadding);
+        (use_tiles && collapse_state == tabs::VerticalTabStripCollapseState::kExpanded
+             ? browseros::appearance::kRailHorizontalPadding
+             : GetLayoutConstant(LayoutConstant::kVerticalTabStripHorizontalPadding));

     // When we are in collapsed state, only one child should be shown per row.
     // During collapse animation and other cases, fit as many as possible.
@@ -421,12 +437,22 @@ views::ProposedLayout PinnedTabContainerView::CalculateVerticalLayout(
             : std::min(
                   children_on_row,
                   static_cast<int>(std::floor((available_width - child_width) /
-                                              (child_width + kTabPadding)) +
+                                              (child_width + tile_gap)) +
                                    1));

+    // A wide rail uses two fixed-height columns. Keep the single-column
+    // collapsed layout and the native split-tab drag geometry.
+    const bool use_two_columns = use_tiles && !contains_split &&
+        collapse_state == tabs::VerticalTabStripCollapseState::kExpanded &&
+        available_width >= 2 * child_width + tile_gap;
+    if (use_two_columns) {
+      children_on_row = 2;
+    }
+    children_on_row = std::max(1, children_on_row);
+
     // Allocate extra space to the tabs.
     available_width -=
-        (children_on_row * child_width) + (kTabPadding * (children_on_row - 1));
+        (children_on_row * child_width) + (tile_gap * (children_on_row - 1));
     child_width += std::floor(available_width / children_on_row);
   }

@@ -435,6 +461,11 @@ views::ProposedLayout PinnedTabContainerView::CalculateVerticalLayout(
     gfx::Rect bounds =
         gfx::Rect(child->GetPreferredSize(views::SizeBounds(child_width, {})));
     bounds.set_width(child_width);
+    if (use_tiles && !contains_split &&
+        GetTabStripCollapseState() ==
+            tabs::VerticalTabStripCollapseState::kExpanded) {
+      bounds.set_height(browseros::appearance::kPinnedTileHeight);
+    }

     auto drag_data = GetVisualDataForDraggedView(*child);
     const bool should_show_child = !(drag_data && drag_data->should_hide);
@@ -451,12 +482,12 @@ views::ProposedLayout PinnedTabContainerView::CalculateVerticalLayout(
     bounds.set_x(child_x);

     if (row_index != 0) {
-      bounds.set_x(bounds.x() + kTabPadding);
+      bounds.set_x(bounds.x() + tile_gap);
     }

     if (!drag_data || !drag_data->should_float) {
       if (row_index != 0) {
-        x += kTabPadding;
+        x += tile_gap;
       }
       x += bounds.width();
       total_width = std::max(total_width, x);
@@ -464,7 +495,7 @@ views::ProposedLayout PinnedTabContainerView::CalculateVerticalLayout(

       row_index++;
       if (row_index >= children_on_row) {
-        y = total_height + kTabPadding;
+        y = total_height + tile_gap;
         row_index = 0;
         x = 0;
       }
