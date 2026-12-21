diff --git a/components/ui_devtools/ui_element.cc b/components/ui_devtools/ui_element.cc
index c6ceda83dc2551706ac223e2e25f6c3b304edd9f..9be059cd766d633e50c9d23e393e51e00f15b86a 100644
--- a/components/ui_devtools/ui_element.cc
+++ b/components/ui_devtools/ui_element.cc
@@ -221,6 +221,10 @@ bool UIElement::DispatchMouseEvent(protocol::DOM::MouseEvent* event) {
   return false;
 }

+bool UIElement::CaptureView(std::string* data) {
+  return false;
+}
+
 bool UIElement::DispatchKeyEvent(protocol::DOM::KeyEvent* event) {
   return false;
 }
