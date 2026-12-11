diff --git a/chrome/browser/extensions/api/side_panel/side_panel_api.h b/chrome/browser/extensions/api/side_panel/side_panel_api.h
index 72a88888eb9fc5acdda1c6b683effd0c2db4cdff..01655400de72b85f072460444e960dce05b213e1 100644
--- a/chrome/browser/extensions/api/side_panel/side_panel_api.h
+++ b/chrome/browser/extensions/api/side_panel/side_panel_api.h
@@ -115,6 +115,36 @@ class SidePanelCloseFunction : public SidePanelApiFunction {
   ResponseAction RunFunction() override;
 };
 
+class SidePanelRooToggleFunction : public SidePanelApiFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("sidePanel.rooToggle",
+                             SIDEPANEL_BROWSEROSTOGGLE)
+  SidePanelRooToggleFunction() = default;
+  SidePanelRooToggleFunction(const SidePanelRooToggleFunction&) =
+      delete;
+  SidePanelRooToggleFunction& operator=(
+      const SidePanelRooToggleFunction&) = delete;
+
+ private:
+  ~SidePanelRooToggleFunction() override = default;
+  ResponseAction RunFunction() override;
+};
+
+class SidePanelRooIsOpenFunction : public SidePanelApiFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("sidePanel.rooIsOpen",
+                             SIDEPANEL_BROWSEROSISOPEN)
+  SidePanelRooIsOpenFunction() = default;
+  SidePanelRooIsOpenFunction(const SidePanelRooIsOpenFunction&) =
+      delete;
+  SidePanelRooIsOpenFunction& operator=(
+      const SidePanelRooIsOpenFunction&) = delete;
+
+ private:
+  ~SidePanelRooIsOpenFunction() override = default;
+  ResponseAction RunFunction() override;
+};
+
 }  // namespace extensions
 
 #endif  // CHROME_BROWSER_EXTENSIONS_API_SIDE_PANEL_SIDE_PANEL_API_H_
