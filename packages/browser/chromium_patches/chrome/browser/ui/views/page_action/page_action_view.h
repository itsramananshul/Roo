diff --git a/chrome/browser/ui/views/page_action/page_action_view.h b/chrome/browser/ui/views/page_action/page_action_view.h
index 020533423f1862b5a2c09b1bb8f7433957f05b72..59fa5a8c6db384195f85593c9d2a62b560fe2486 100644
--- a/chrome/browser/ui/views/page_action/page_action_view.h
+++ b/chrome/browser/ui/views/page_action/page_action_view.h
@@ -58,6 +58,7 @@ class PageActionView : public IconLabelBubbleView,
   std::u16string GetTooltipText() const override;
   std::u16string GetAccessibleName() const override;
   void SetVisible(bool visible) override;
+  void SetPresentationSuppressed(bool suppressed);
   IconLabelBubbleView* GetIconLabelBubbleViewNotMigrated() override;

   // Sets the controller for this view, and attaches this view in the
@@ -238,6 +239,7 @@ class PageActionView : public IconLabelBubbleView,
   bool chip_shown_metric_recorded_ = false;
   // Logical visibility. GetVisible() can be overridden by layouts/animations.
   bool declared_visible_ = false;
+  bool presentation_suppressed_ = false;

   // Used to record click event histogram. It's initialized to base::DoNothing()
   // for testing purpose.
