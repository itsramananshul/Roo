diff --git a/chrome/browser/ui/views/toolbar/split_tabs_button.cc b/chrome/browser/ui/views/toolbar/split_tabs_button.cc
index aba398bb949c440739e2834f24ff204c58ed536c..8c6eb5306e8ce52c62ef4a1855f2c192ac8c1562 100644
--- a/chrome/browser/ui/views/toolbar/split_tabs_button.cc
+++ b/chrome/browser/ui/views/toolbar/split_tabs_button.cc
@@ -13,6 +13,7 @@
 #include "base/i18n/rtl.h"
 #include "chrome/app/vector_icons/vector_icons.h"
 #include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/ui/actions/chrome_action_id.h"
 #include "chrome/browser/ui/browser_commands.h"
 #include "chrome/browser/ui/browser_element_identifiers.h"
@@ -200,7 +201,8 @@ void SplitTabsToolbarButton::UpdateButtonVisibility() {
   const bool is_active_tab_in_split = IsActiveTabInSplit();
   UpdateButtonIcon();
   UpdateStatusIndicator(is_active_tab_in_split);
-  SetVisible(pin_state_.GetValue() || is_active_tab_in_split);
+  SetVisible(!browseros::UsesNewLook(browser_->GetProfile()->GetPrefs()) &&
+             (pin_state_.GetValue() || is_active_tab_in_split));
   UpdateAccessibilityRole(is_active_tab_in_split);
   UpdateAccessibilityLabel(is_active_tab_in_split);
   MaybeAbortIndirectAccessIPH();
