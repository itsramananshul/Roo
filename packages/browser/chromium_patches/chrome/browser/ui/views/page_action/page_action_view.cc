diff --git a/chrome/browser/ui/views/page_action/page_action_view.cc b/chrome/browser/ui/views/page_action/page_action_view.cc
index 8b1af6fc04522a81fd72398202dcc59d97038eec..39f5ffacd9bf6fbb8de07e3cba0f9e3428cc9068 100644
--- a/chrome/browser/ui/views/page_action/page_action_view.cc
+++ b/chrome/browser/ui/views/page_action/page_action_view.cc
@@ -299,7 +299,15 @@ std::u16string PageActionView::GetAccessibleName() const {
 }

 void PageActionView::SetVisible(bool visible) {
-  IconLabelBubbleView::SetVisible(visible);
+  IconLabelBubbleView::SetVisible(visible && !presentation_suppressed_);
+}
+
+void PageActionView::SetPresentationSuppressed(bool suppressed) {
+  if (presentation_suppressed_ == suppressed) {
+    return;
+  }
+  presentation_suppressed_ = suppressed;
+  SetVisible(declared_visible_);
 }

 bool PageActionView::GetDeclaredVisible() const {
