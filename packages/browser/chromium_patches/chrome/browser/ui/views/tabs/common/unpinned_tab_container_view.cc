diff --git a/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view.cc b/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view.cc
index 3ff37eb2f462c45960edc557bbc63b6cebaf6af2..3665e74619e7a6600b9f0b63d960a9b3ca380fee 100644
--- a/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view.cc
+++ b/chrome/browser/ui/views/tabs/common/unpinned_tab_container_view.cc
@@ -4,6 +4,8 @@

 #include "chrome/browser/ui/views/tabs/common/unpinned_tab_container_view.h"

+#include <utility>
+
 #include "chrome/browser/ui/layout_constants.h"
 #include "chrome/browser/ui/tabs/tab_style.h"
 #include "chrome/browser/ui/views/tabs/common/dragged_tabs_container.h"
@@ -186,6 +188,19 @@ UnpinnedTabContainerView::GetLinkDropIndex(const gfx::Point& loc_in_container) {
                                                   std::nullopt);
 }

+void UnpinnedTabContainerView::SetRooNewTabRow(
+    std::unique_ptr<views::View> row) {
+  if (roo_new_tab_row_) {
+    views::View* previous_row = roo_new_tab_row_.get();
+    roo_new_tab_row_ = nullptr;
+    RemoveChildViewT(previous_row);
+  }
+  if (row) {
+    roo_new_tab_row_ = AddChildView(std::move(row));
+  }
+  InvalidateLayout();
+}
+
 bool UnpinnedTabContainerView::IsDragging() const {
   if (!collection_node_ || !collection_node_->GetController()) {
     return false;
