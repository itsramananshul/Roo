diff --git a/chrome/browser/ui/tabs/vertical_tab_strip_state_controller.cc b/chrome/browser/ui/tabs/vertical_tab_strip_state_controller.cc
index 22ece00a8c729ef5ada1d20afa2e289b8fd95d16..1885764e280b6dee316606b2869db6c68e174b55 100644
--- a/chrome/browser/ui/tabs/vertical_tab_strip_state_controller.cc
+++ b/chrome/browser/ui/tabs/vertical_tab_strip_state_controller.cc
@@ -12,6 +12,7 @@
 #include "base/strings/string_number_conversions.h"
 #include "base/strings/to_string.h"
 #include "base/timer/timer.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/app/vector_icons/vector_icons.h"
 #include "chrome/browser/profiles/profile.h"
 #include "chrome/browser/sessions/session_service.h"
@@ -58,6 +59,12 @@ VerticalTabStripStateController::VerticalTabStripStateController(
       browser_window_(browser_window),
       scoped_unowned_user_data_(browser_window->GetUnownedUserDataHost(),
                                 *this) {
+  browseros::SyncVerticalTabsPref(pref_service_);
+  // Roo's switch shows the layout in use, also when it was last changed in
+  // Chromium's own settings.
+  pref_service_->SetBoolean(browseros::prefs::kVerticalTabsEnabled,
+                            pref_service_->GetBoolean(prefs::kVerticalTabsEnabled));
+
   pref_change_registrar_.Init(pref_service_);
 
   is_vertical_tabs_enabled_ =
@@ -79,6 +86,16 @@ VerticalTabStripStateController::VerticalTabStripStateController(
             base::Unretained(this)));
   }
 
+  pref_change_registrar_.Add(
+      browseros::prefs::kVerticalTabsEnabled,
+      base::BindRepeating(
+          [](PrefService* ps) {
+            ps->SetBoolean(
+                prefs::kVerticalTabsEnabled,
+                ps->GetBoolean(browseros::prefs::kVerticalTabsEnabled));
+          },
+          base::Unretained(pref_service_)));
+
   if (restored_state_collapsed.has_value()) {
     SetCollapsed(restored_state_collapsed.value());
   }
@@ -312,6 +329,8 @@ void VerticalTabStripStateController::NotifyModeChanged() {
 void VerticalTabStripStateController::OnModeChanged() {
   const bool new_enabled =
       pref_service_->GetBoolean(prefs::kVerticalTabsEnabled);
+  pref_service_->SetBoolean(browseros::prefs::kVerticalTabsEnabled,
+                            new_enabled);
   if (new_enabled &&
       !pref_service_->GetBoolean(prefs::kVerticalTabsEnabledFirstTime)) {
     base::RecordAction(
