diff --git a/chrome/browser/ui/views/profiles/profile_menu_view.cc b/chrome/browser/ui/views/profiles/profile_menu_view.cc
index bf179e0a15c8a5f1fd51d6e95b6a05ad74c8bbaf..17c7aa4470372598c392b4a495ff8ecb6047e2f2 100644
--- a/chrome/browser/ui/views/profiles/profile_menu_view.cc
+++ b/chrome/browser/ui/views/profiles/profile_menu_view.cc
@@ -34,6 +34,7 @@
 #include "chrome/browser/profiles/profile_manager.h"
 #include "chrome/browser/profiles/profile_metrics.h"
 #include "chrome/browser/profiles/profile_window.h"
+#include "chrome/browser/ui/views/frame/browser_view.h"
 #include "chrome/browser/profiles/profiles_state.h"
 #include "chrome/browser/signin/account_consistency_mode_manager.h"
 #include "chrome/browser/signin/account_preview_data_service_factory.h"
@@ -440,16 +441,19 @@ void ProfileMenuView::OnOtherProfileSelected(
     GetWidget()->CloseWithReason(views::Widget::ClosedReason::kUnspecified);
     // Switch to the selected profile and launch a HaTS survey for the
     // associated non-webapp browser.
-    profiles::SwitchToProfile(
-        profile_path, /*always_create=*/false,
-        base::BindOnce([](BrowserWindowInterface* browser) {
-          if (!browser) {
-            return;
-          }
-          signin::LaunchHatsSurveyForProfile(
-              kHatsSurveyTriggerIdentitySwitchProfileFromProfileMenu,
-              browser->GetProfile());
-        }));
+    auto survey = base::BindOnce([](BrowserWindowInterface* browser) {
+      if (browser) {
+        signin::LaunchHatsSurveyForProfile(
+            kHatsSurveyTriggerIdentitySwitchProfileFromProfileMenu,
+            browser->GetProfile());
+      }
+    });
+    if (auto* view = BrowserView::GetBrowserViewForBrowser(&browser())) {
+      view->SwitchRooProfileTo(profile_path, std::move(survey));
+    } else {
+      profiles::SwitchToProfile(profile_path, /*always_create=*/false,
+                                std::move(survey));
+    }
   } else {
     // Open the same web app for another profile.
     // On non-macOS the only allowlisted case is PasswordManager WebApp, which
