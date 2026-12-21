diff --git a/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view.h b/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view.h
index 962216bdc7d15faea7d2bb9c4bc84a8d9be80a7d..5da52396ede38ea4258e410328ea9d5d08bdf823 100644
--- a/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view.h
+++ b/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view.h
@@ -5,6 +5,8 @@
 #ifndef CHROME_BROWSER_UI_VIEWS_TABS_COMMON_UNPINNED_TAB_CONTAINER_VIEW_H_
 #define CHROME_BROWSER_UI_VIEWS_TABS_COMMON_UNPINNED_TAB_CONTAINER_VIEW_H_

+#include <memory>
+
 #include "base/callback_list.h"
 #include "base/memory/raw_ptr.h"
 #include "chrome/browser/ui/views/frame/browser_root_view.h"
@@ -55,6 +57,10 @@ class UnpinnedTabContainerView
   // occupy once current animations complete.
   gfx::Size GetTargetPreferredSize() const;

+  // A control in the scrollable list with no TabCollectionNode. It must never
+  // participate in tab selection, persistence or drop-index calculations.
+  void SetRooNewTabRow(std::unique_ptr<views::View> row);
+
   // Returns the total preferred width of all visible children at standard size,
   // ignoring any active tab closing mode override.
   int GetUnconstrainedPreferredWidth() const;
@@ -82,6 +88,7 @@ class UnpinnedTabContainerView
   void ResetCollectionNode();

   raw_ptr<TabCollectionNode> collection_node_;
+  raw_ptr<views::View> roo_new_tab_row_ = nullptr;

   // The available main-axis space allocated by TabStripViewLayout.
   views::SizeBound available_space_;
