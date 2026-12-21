diff --git a/chrome/browser/ui/views/page_action/page_action_view.cc b/chrome/browser/ui/views/page_action/page_action_view.cc
index 8b1af6fc04522a81fd72398202dcc59d97038eec..95756762622dadb9c09eb92f4e36981743f5ea58 100644
--- a/chrome/browser/ui/views/page_action/page_action_view.cc
+++ b/chrome/browser/ui/views/page_action/page_action_view.cc
@@ -301,3 +301,16 @@ std::u16string PageActionView::GetAccessibleName() const {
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
+  SetVisible(observation_.IsObserving() && declared_visible_);
+  // Model changes skip icon updates while the action is hidden. Reveal the
+  // current image before the omnibox measures the action's preferred width.
+  if (GetVisible()) {
+    UpdateIconImage();
+  }
 }
