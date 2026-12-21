diff --git a/components/ui_devtools/ui_element.h b/components/ui_devtools/ui_element.h
index 6a1b61c94e82ea1d2928d285b4141344eaa76eb8..4213500119fe11e1440e90ff14463fa1ff701e5c 100644
--- a/components/ui_devtools/ui_element.h
+++ b/components/ui_devtools/ui_element.h
@@ -227,6 +227,8 @@ class UI_DEVTOOLS_EXPORT UIElement {

   virtual bool DispatchKeyEvent(protocol::DOM::KeyEvent* event);

+  virtual bool CaptureView(std::string* data);
+
  protected:
   UIElement(const UIElementType type,
             UIElementDelegate* delegate,
