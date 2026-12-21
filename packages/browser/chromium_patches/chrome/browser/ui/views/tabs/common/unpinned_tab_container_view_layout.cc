diff --git a/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view_layout.cc b/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view_layout.cc
index 5dd9f7ef1a654962bb86aba3003319015f4c7eec..af7e92387e2dd346eda1771ed4251042021b8dde 100644
--- a/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view_layout.cc
+++ b/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view_layout.cc
@@ -9,4 +9,9 @@
 
 #include "base/numerics/safe_conversions.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_appearance_metrics.h"
+#include "chrome/browser/ui/views/frame/browser_view.h"
+#include "components/prefs/pref_service.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/ui/layout_constants.h"
 #include "chrome/browser/ui/tabs/tab_style.h"
@@ -225,7 +230,46 @@ views::ProposedLayout UnpinnedTabContainerViewLayout::CalculateVerticalLayout(
   auto collapse_state = tab_container_view->GetTabStripCollapseState();
 
+  const auto* browser_view =
+      tab_container_view->collection_node_->GetController()->GetBrowserView();
+  const auto* prefs = browser_view ? browser_view->GetProfile()->GetPrefs()
+                                   : nullptr;
+  const bool new_rail = browseros::UsesNewLook(prefs) &&
+      collapse_state == tabs::VerticalTabStripCollapseState::kExpanded;
   const int horizontal_padding =
-      GetLayoutConstant(LayoutConstant::kVerticalTabStripHorizontalPadding);
+      new_rail ? 0
+               : GetLayoutConstant(LayoutConstant::kVerticalTabStripHorizontalPadding);
+
+  // Keep the model order, which the native drag and keyboard code depends on.
+  // The control follows the last visible group, or starts the list with no
+  // groups. A previously interleaved tab stays in its user-chosen position.
+  const views::View* last_visible_group = nullptr;
+  auto* new_tab_row = tab_container_view->roo_new_tab_row_.get();
+  if (new_tab_row) {
+    for (auto* child : children) {
+      if (views::IsViewClass<TabGroupView>(child) &&
+          IsChildVisibleInContainer(tab_container_view, focused_group_id, child)) {
+        last_visible_group = child;
+      }
+    }
+  }
+  const auto add_new_tab_row = [&] {
+    const auto available_width =
+        size_bounds.width() - 2 * horizontal_padding;
+    const gfx::Size preferred =
+        new_tab_row->GetPreferredSize(views::SizeBounds(available_width, {}));
+    const int row_width = available_width.value_or(preferred.width());
+    height += browseros::appearance::kNewTabDividerMarginTop;
+    layouts.child_layouts.emplace_back(
+        new_tab_row, true, gfx::Rect(horizontal_padding, height, row_width,
+                                    preferred.height()));
+    height += preferred.height();
+    width = std::max(width, horizontal_padding + row_width);
+  };
+
+  if (new_tab_row && !last_visible_group) {
+    add_new_tab_row();
+  }
 
+  int last_gap = 0;
   for (auto* child : children) {
     int x =
@@ -271,11 +315,18 @@ views::ProposedLayout UnpinnedTabContainerViewLayout::CalculateVerticalLayout(
     }
     layouts.child_layouts.emplace_back(child, true, bounds);
-    height += bounds.height() + kTabVerticalPadding;
+    const bool group = views::IsViewClass<TabGroupView>(child);
+    last_gap = new_rail ? (group ? browseros::appearance::kGroupCardGap
+                                : browseros::appearance::kLooseTabGap)
+                       : kTabVerticalPadding;
+    height += bounds.height() + last_gap;
     width = std::max(width, bounds.width() + bounds.x());
+    if (new_tab_row && child == last_visible_group) {
+      height -= last_gap;
+      last_gap = 0;
+      add_new_tab_row();
+    }
   }
 
-  if (height > 0) {
-    height -= kTabVerticalPadding;
-  }
+  height -= last_gap;
 
   if (tab_container_view->IsHandlingDrag()) {
@@ -354,6 +405,10 @@ gfx::Size UnpinnedTabContainerViewLayout::CalculateVerticalMinimumSize(
                       std::min(1.5f, static_cast<float>(num_children))) +
       (num_children > 1 ? kTabVerticalPadding : 0);
+  const int row_height = tab_container_view->roo_new_tab_row_
+                             ? browseros::appearance::kNewTabDividerMarginTop +
+                                   tab_container_view->roo_new_tab_row_->GetMinimumSize().height()
+                             : 0;
   return gfx::Size(GetLayoutConstant(LayoutConstant::kVerticalTabMinWidth),
-                   min_height);
+                   std::max(min_height, row_height));
 }
 
