diff --git a/chrome/browser/extensions/api/roo/roo_api.h b/chrome/browser/extensions/api/roo/roo_api.h
new file mode 100644
index 0000000000000000000000000000000000000000..af8939cecbd17365e6725eaa14f19075560bb7de
--- /dev/null
+++ b/chrome/browser/extensions/api/roo/roo_api.h
@@ -0,0 +1,162 @@
+// Copyright 2024 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_EXTENSIONS_API_ROO_ROO_API_H_
+#define CHROME_BROWSER_EXTENSIONS_API_ROO_ROO_API_H_
+
+#include "extensions/browser/extension_function.h"
+#include "ui/shell_dialogs/select_file_dialog.h"
+
+namespace extensions::api {
+
+class BrowserOSGetPrefFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.getPref", BROWSER_OS_GETPREF)
+
+  BrowserOSGetPrefFunction() = default;
+
+ protected:
+  ~BrowserOSGetPrefFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class BrowserOSSetPrefFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.setPref", BROWSER_OS_SETPREF)
+
+  BrowserOSSetPrefFunction() = default;
+
+ protected:
+  ~BrowserOSSetPrefFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class BrowserOSLogMetricFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.logMetric", BROWSER_OS_LOGMETRIC)
+
+  BrowserOSLogMetricFunction() = default;
+
+ protected:
+  ~BrowserOSLogMetricFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class BrowserOSGetVersionNumberFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.getVersionNumber",
+                             BROWSER_OS_GETVERSIONNUMBER)
+
+  BrowserOSGetVersionNumberFunction() = default;
+
+ protected:
+  ~BrowserOSGetVersionNumberFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class BrowserOSGetBrowserosVersionNumberFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.getRooVersionNumber",
+                             BROWSER_OS_GETBROWSEROSVERSIONNUMBER)
+
+  BrowserOSGetBrowserosVersionNumberFunction() = default;
+
+ protected:
+  ~BrowserOSGetBrowserosVersionNumberFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class BrowserOSChoosePathFunction : public ExtensionFunction,
+                                    public ui::SelectFileDialog::Listener {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.choosePath", BROWSER_OS_CHOOSEPATH)
+
+  BrowserOSChoosePathFunction();
+  BrowserOSChoosePathFunction(const BrowserOSChoosePathFunction&) = delete;
+  BrowserOSChoosePathFunction& operator=(const BrowserOSChoosePathFunction&) =
+      delete;
+
+  // ui::SelectFileDialog::Listener:
+  void FileSelected(const ui::SelectedFileInfo& file, int index) override;
+  void FileSelectionCanceled() override;
+
+ protected:
+  ~BrowserOSChoosePathFunction() override;
+
+  ResponseAction Run() override;
+
+ private:
+  scoped_refptr<ui::SelectFileDialog> select_file_dialog_;
+};
+
+class BrowserOSShowToastFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.showToast", BROWSER_OS_SHOWTOAST)
+
+  BrowserOSShowToastFunction() = default;
+
+ protected:
+  ~BrowserOSShowToastFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class BrowserOSShowInfoBarFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.showInfoBar", BROWSER_OS_SHOWINFOBAR)
+
+  BrowserOSShowInfoBarFunction() = default;
+
+ protected:
+  ~BrowserOSShowInfoBarFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class BrowserOSRequestAttentionFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.requestAttention",
+                             BROWSER_OS_REQUESTATTENTION)
+
+  BrowserOSRequestAttentionFunction() = default;
+
+ protected:
+  ~BrowserOSRequestAttentionFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class BrowserOSCancelAttentionFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.cancelAttention",
+                             BROWSER_OS_CANCELATTENTION)
+
+  BrowserOSCancelAttentionFunction() = default;
+
+ protected:
+  ~BrowserOSCancelAttentionFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class BrowserOSSetDockBadgeFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.setDockBadge", BROWSER_OS_SETDOCKBADGE)
+
+  BrowserOSSetDockBadgeFunction() = default;
+
+ protected:
+  ~BrowserOSSetDockBadgeFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+}  // namespace extensions::api
+
+#endif  // CHROME_BROWSER_EXTENSIONS_API_ROO_ROO_API_H_
