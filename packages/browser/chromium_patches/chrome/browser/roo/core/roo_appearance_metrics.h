diff --git a/chrome/browser/roo/core/roo_appearance_metrics.h b/chrome/browser/roo/core/roo_appearance_metrics.h
new file mode 100644
index 0000000000000000000000000000000000000000..b610fd8f7cdccdd93393b7c5672adcf5748bb130
--- /dev/null
+++ b/chrome/browser/roo/core/roo_appearance_metrics.h
@@ -0,0 +1,49 @@
+// Copyright 2026 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_ROO_CORE_ROO_APPEARANCE_METRICS_H_
+#define CHROME_BROWSER_ROO_CORE_ROO_APPEARANCE_METRICS_H_
+
+namespace browseros::appearance {
+
+// CSS pixels in the v13 desktop prototype map to Views DIPs. Apply these
+// only to New desktop chrome so touch and custom windows keep their targets.
+inline constexpr int kRailWidth = 222;
+inline constexpr int kRailHorizontalPadding = 11;
+inline constexpr int kRailTopPadding = 6;
+inline constexpr int kRailBottomPadding = 16;
+inline constexpr int kProfileRowHeight = 32;
+inline constexpr int kProfileRowBottomMargin = 9;
+inline constexpr int kProfileButtonWidth = 38;
+inline constexpr int kProfileButtonHeight = 27;
+inline constexpr int kPandaSize = 24;
+inline constexpr int kPinnedTileHeight = 40;
+inline constexpr int kPinnedTileGap = 6;
+inline constexpr int kPinnedGridBottomMargin = 12;
+inline constexpr int kPinnedTileRadius = 8;
+inline constexpr int kGroupCardPadding = 4;
+inline constexpr int kGroupCardGap = 6;
+inline constexpr int kGroupTitleHeight = 34;
+inline constexpr int kGroupTabIndent = 10;
+inline constexpr int kTabRowHeight = 35;
+inline constexpr int kTabRadius = 7;
+inline constexpr int kLooseTabGap = 1;
+inline constexpr int kNewTabDividerMarginTop = 9;
+inline constexpr int kNewTabDividerPadding = 8;
+inline constexpr int kNewTabRowBottomMargin = 3;
+inline constexpr int kToolbarHeight = 43;
+inline constexpr int kToolbarLeadingPadding = 7;
+inline constexpr int kToolbarGap = 6;
+inline constexpr int kNavButtonSize = 28;
+inline constexpr int kNavButtonGap = 2;
+inline constexpr int kAddressBarHeight = 32;
+inline constexpr int kAddressBarRadius = 8;
+inline constexpr int kToolbarChatButtonHeight = 27;
+inline constexpr int kToolbarGripWidth = 48;
+inline constexpr int kWorkspaceGutter = 4;
+inline constexpr int kWorkspaceRadius = 9;
+
+}  // namespace browseros::appearance
+
+#endif  // CHROME_BROWSER_ROO_CORE_ROO_APPEARANCE_METRICS_H_
