diff --git a/chrome/browser/ui/views/tabs/common/pinned_tab_container_view.cc b/chrome/browser/ui/views/tabs/common/pinned_tab_container_view.cc
index 4c53686233f550e3ced7fdf4a75c85301fea17a9..f64c5d6a9010f716a8858cabda50013c1f5e8621 100644
--- a/chrome/browser/ui/views/tabs/common/pinned_tab_container_view.cc
+++ b/chrome/browser/ui/views/tabs/common/pinned_tab_container_view.cc
@@ -5,6 +5,10 @@
 #include "chrome/browser/ui/views/tabs/common/pinned_tab_container_view.h"

 #include "base/i18n/rtl.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
+#include "chrome/browser/ui/views/frame/browser_view.h"
+#include "components/prefs/pref_service.h"
 #include "chrome/browser/ui/layout_constants.h"
 #include "chrome/browser/ui/tabs/features.h"
 #include "chrome/browser/ui/tabs/tab_style.h"
@@ -390,6 +394,11 @@ views::ProposedLayout PinnedTabContainerView::CalculateVerticalLayout(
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
@@ -424,6 +433,16 @@ views::ProposedLayout PinnedTabContainerView::CalculateVerticalLayout(
                                               (child_width + kTabPadding)) +
                                    1));

+    // A wide rail uses two fixed-height columns. Keep the single-column
+    // collapsed layout and the native split-tab drag geometry.
+    const bool use_two_columns = use_tiles && !contains_split &&
+        collapse_state == tabs::VerticalTabStripCollapseState::kExpanded &&
+        available_width >= 2 * child_width + kTabPadding;
+    if (use_two_columns) {
+      children_on_row = 2;
+    }
+    children_on_row = std::max(1, children_on_row);
+
     // Allocate extra space to the tabs.
     available_width -=
         (children_on_row * child_width) + (kTabPadding * (children_on_row - 1));
@@ -435,6 +454,11 @@ views::ProposedLayout PinnedTabContainerView::CalculateVerticalLayout(
     gfx::Rect bounds =
         gfx::Rect(child->GetPreferredSize(views::SizeBounds(child_width, {})));
     bounds.set_width(child_width);
+    if (use_tiles && !contains_split &&
+        GetTabStripCollapseState() ==
+            tabs::VerticalTabStripCollapseState::kExpanded) {
+      bounds.set_height(40);
+    }

     auto drag_data = GetVisualDataForDraggedView(*child);
     const bool should_show_child = !(drag_data && drag_data->should_hide);
