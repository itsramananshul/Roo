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
+class RooGetPrefFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.getPref", BROWSER_OS_GETPREF)
+
+  RooGetPrefFunction() = default;
+
+ protected:
+  ~RooGetPrefFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class RooSetPrefFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.setPref", BROWSER_OS_SETPREF)
+
+  RooSetPrefFunction() = default;
+
+ protected:
+  ~RooSetPrefFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class RooLogMetricFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.logMetric", BROWSER_OS_LOGMETRIC)
+
+  RooLogMetricFunction() = default;
+
+ protected:
+  ~RooLogMetricFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class RooGetVersionNumberFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.getVersionNumber",
+                             BROWSER_OS_GETVERSIONNUMBER)
+
+  RooGetVersionNumberFunction() = default;
+
+ protected:
+  ~RooGetVersionNumberFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class RooGetRooVersionNumberFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.getRooVersionNumber",
+                             BROWSER_OS_GETBROWSEROSVERSIONNUMBER)
+
+  RooGetRooVersionNumberFunction() = default;
+
+ protected:
+  ~RooGetRooVersionNumberFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class RooChoosePathFunction : public ExtensionFunction,
+                                    public ui::SelectFileDialog::Listener {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.choosePath", BROWSER_OS_CHOOSEPATH)
+
+  RooChoosePathFunction();
+  RooChoosePathFunction(const RooChoosePathFunction&) = delete;
+  RooChoosePathFunction& operator=(const RooChoosePathFunction&) =
+      delete;
+
+  // ui::SelectFileDialog::Listener:
+  void FileSelected(const ui::SelectedFileInfo& file, int index) override;
+  void FileSelectionCanceled() override;
+
+ protected:
+  ~RooChoosePathFunction() override;
+
+  ResponseAction Run() override;
+
+ private:
+  scoped_refptr<ui::SelectFileDialog> select_file_dialog_;
+};
+
+class RooShowToastFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.showToast", BROWSER_OS_SHOWTOAST)
+
+  RooShowToastFunction() = default;
+
+ protected:
+  ~RooShowToastFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class RooShowInfoBarFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.showInfoBar", BROWSER_OS_SHOWINFOBAR)
+
+  RooShowInfoBarFunction() = default;
+
+ protected:
+  ~RooShowInfoBarFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class RooRequestAttentionFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.requestAttention",
+                             BROWSER_OS_REQUESTATTENTION)
+
+  RooRequestAttentionFunction() = default;
+
+ protected:
+  ~RooRequestAttentionFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class RooCancelAttentionFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.cancelAttention",
+                             BROWSER_OS_CANCELATTENTION)
+
+  RooCancelAttentionFunction() = default;
+
+ protected:
+  ~RooCancelAttentionFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+class RooSetDockBadgeFunction : public ExtensionFunction {
+ public:
+  DECLARE_EXTENSION_FUNCTION("roo.setDockBadge", BROWSER_OS_SETDOCKBADGE)
+
+  RooSetDockBadgeFunction() = default;
+
+ protected:
+  ~RooSetDockBadgeFunction() override = default;
+
+  ResponseAction Run() override;
+};
+
+}  // namespace extensions::api
+
+#endif  // CHROME_BROWSER_EXTENSIONS_API_ROO_ROO_API_H_
