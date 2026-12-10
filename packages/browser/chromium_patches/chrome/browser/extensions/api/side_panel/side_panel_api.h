diff --git a/chrome/browser/extensions/api/side_panel/side_panel_api.h b/chrome/browser/extensions/api/side_panel/side_panel_api.h
index 72a88888eb9fc5acdda1c6b683effd0c2db4cdff..01655400de72b85f072460444e960dce05b213e1 100644
--- a/chrome/browser/extensions/api/side_panel/side_panel_api.h
+++ b/chrome/browser/extensions/api/side_panel/side_panel_api.h
@@ -115,6 +115,36 @@ class SidePanelCloseFunction : public SidePanelApiFunction {
   ResponseAction RunFunction() override;
 };
 
+class SidePanelBrowserosToggleFunction : public SidePanelApiFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("sidePanel.rooToggle",
+                             SIDEPANEL_BROWSEROSTOGGLE)
+  SidePanelBrowserosToggleFunction() = default;
+  SidePanelBrowserosToggleFunction(const SidePanelBrowserosToggleFunction&) =
+      delete;
+  SidePanelBrowserosToggleFunction& operator=(
+      const SidePanelBrowserosToggleFunction&) = delete;
+
+ private:
+  ~SidePanelBrowserosToggleFunction() override = default;
+  ResponseAction RunFunction() override;
+};
+
+class SidePanelBrowserosIsOpenFunction : public SidePanelApiFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("sidePanel.rooIsOpen",
+                             SIDEPANEL_BROWSEROSISOPEN)
+  SidePanelBrowserosIsOpenFunction() = default;
+  SidePanelBrowserosIsOpenFunction(const SidePanelBrowserosIsOpenFunction&) =
+      delete;
+  SidePanelBrowserosIsOpenFunction& operator=(
+      const SidePanelBrowserosIsOpenFunction&) = delete;
+
+ private:
+  ~SidePanelBrowserosIsOpenFunction() override = default;
+  ResponseAction RunFunction() override;
+};
+
 }  // namespace extensions
 
 #endif  // CHROME_BROWSER_EXTENSIONS_API_SIDE_PANEL_SIDE_PANEL_API_H_
