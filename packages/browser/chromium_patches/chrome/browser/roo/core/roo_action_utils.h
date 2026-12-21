diff --git a/chrome/browser/roo/core/roo_action_utils.h b/chrome/browser/roo/core/roo_action_utils.h
new file mode 100644
index 0000000000000000000000000000000000000000..474e981ded6bc24971a561ee31bfc99ca21ce741
--- /dev/null
+++ b/chrome/browser/roo/core/roo_action_utils.h
@@ -0,0 +1,61 @@
+// Copyright 2025 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_ROO_CORE_ROO_ACTION_UTILS_H_
+#define CHROME_BROWSER_ROO_CORE_ROO_ACTION_UTILS_H_
+
+#include <string>
+#include <string_view>
+
+#include "base/containers/fixed_flat_set.h"
+#include "chrome/browser/roo/core/roo_constants.h"
+#include "chrome/browser/ui/actions/chrome_action_id.h"
+#include "chrome/browser/ui/side_panel/side_panel_entry_key.h"
+#include "chrome/browser/ui/ui_features.h"
+#include "chrome/common/chrome_features.h"
+#include "extensions/common/constants.h"
+#include "ui/actions/actions.h"
+
+namespace browseros {
+
+constexpr auto kBrowserOSNativeActionIds =
+    base::MakeFixedFlatSet<actions::ActionId>({
+        kActionSidePanelShowThirdPartyLlm,
+    });
+
+inline bool IsBrowserOSAction(actions::ActionId id) {
+  if (id == kActionRooAgent) {
+    return extensions::kHasRooAssistantComponent;
+  }
+
+  if (kBrowserOSNativeActionIds.contains(id)) {
+    return true;
+  }
+
+  for (const auto& ext_id : browseros::GetActiveBrowserOSExtensionIds()) {
+    if (!browseros::IsBrowserOSLabelledExtension(ext_id)) {
+      continue;
+    }
+    auto ext_action_id = actions::ActionIdMap::StringToActionId(
+        SidePanelEntryKey(SidePanelEntryId::kExtension, ext_id).ToString());
+    if (ext_action_id && id == *ext_action_id) {
+      return true;
+    }
+  }
+
+  return false;
+}
+
+inline const base::Feature* GetFeatureForBrowserOSAction(actions::ActionId id) {
+  switch (id) {
+    case kActionSidePanelShowThirdPartyLlm:
+      return &features::kThirdPartyLlmPanel;
+    default:
+      return nullptr;
+  }
+}
+
+}  // namespace browseros
+
+#endif  // CHROME_BROWSER_ROO_CORE_ROO_ACTION_UTILS_H_
