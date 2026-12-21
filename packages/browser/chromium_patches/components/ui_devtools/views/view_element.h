diff --git a/components/ui_devtools/views/view_element.h b/components/ui_devtools/views/view_element.h
index 0f081ae6176d2e7c0326f9052ad1e654527f9138..ec3cb4e3879ebd1c47cccdc5a3b7f8dd469d1940 100644
--- a/components/ui_devtools/views/view_element.h
+++ b/components/ui_devtools/views/view_element.h
@@ -47,6 +47,7 @@ class ViewElement : public views::ViewObserver, public UIElementWithMetaData {
   bool FindMatchByElementID(const ui::ElementIdentifier& identifier) override;
   bool DispatchMouseEvent(protocol::DOM::MouseEvent* event) override;
   bool DispatchKeyEvent(protocol::DOM::KeyEvent* event) override;
+  bool CaptureView(std::string* data) override;

  protected:
   ui::metadata::ClassMetaData* GetClassMetaData() const override;
