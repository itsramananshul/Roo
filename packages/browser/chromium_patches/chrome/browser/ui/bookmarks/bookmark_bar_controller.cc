diff --git a/chrome/browser/ui/bookmarks/bookmark_bar_controller.cc b/chrome/browser/ui/bookmarks/bookmark_bar_controller.cc
index 68287f6eb78bf85479a488bee3be414657db072a..fd1c60a6481dc1a87cfe754ef17b0fc59ef253f6 100644
--- a/chrome/browser/ui/bookmarks/bookmark_bar_controller.cc
+++ b/chrome/browser/ui/bookmarks/bookmark_bar_controller.cc
@@ -8,4 +8,5 @@
 #include "base/types/to_address.h"
 #include "chrome/browser/bookmarks/bookmark_model_factory.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/defaults.h"
 #include "chrome/browser/profiles/profile.h"
@@ -65,4 +66,11 @@ bool IsShowingNTP(content::WebContents* web_contents) {
 }

+void UpdateRooBookmarkBarDefault(PrefService* prefs) {
+  // Classic keeps Roo's existing default. The preference store still gives
+  // policy, extensions and saved user values priority in either look.
+  prefs->SetDefaultPrefValue(bookmarks::prefs::kShowBookmarkBar,
+                             base::Value(!browseros::UsesNewLook(prefs)));
+}
+
 }  // namespace

@@ -79,5 +87,23 @@ BookmarkBarController::BookmarkBarController(BrowserWindowInterface& browser,
   Profile* profile = browser_->GetProfile();
   PrefService* prefs = profile->GetPrefs();
+  UpdateRooBookmarkBarDefault(prefs);
+  // Seed Chromium's pref before this controller computes its initial state.
+  // Existing upstream user choices win; later BrowserOS setting changes
+  // explicitly update the upstream pref observed below. The window-scoped
+  // registrar removes this callback before the profile's prefs are destroyed.
+  browseros::SyncShowTabGroupsInBookmarkBarPref(prefs);
   pref_change_registrar_.Init(prefs);
+  pref_change_registrar_.Add(
+      browseros::prefs::kAppearanceLook,
+      base::BindRepeating(
+          [](BookmarkBarController* controller, PrefService* prefs) {
+            UpdateRooBookmarkBarDefault(prefs);
+            controller->UpdateBookmarkBarState(StateChangeReason::kPrefChange);
+          },
+          base::Unretained(this), base::Unretained(prefs)));
+  pref_change_registrar_.Add(
+      browseros::prefs::kShowTabGroupsInBookmarkBar,
+      base::BindRepeating(&browseros::ApplyShowTabGroupsInBookmarkBarPref,
+                          base::Unretained(prefs)));
   pref_change_registrar_.Add(
       bookmarks::prefs::kShowBookmarkBar,
@@ -252,11 +278,15 @@ bool BookmarkBarController::ShouldShowBookmarkBar() const {
   if (base::FeatureList::IsEnabled(
           ntp_features::kNtpSimplificationBookmarkBar)) {
-    if (prefs->GetInteger(bookmarks::prefs::kBookmarkBarVisibilityState) ==
-        static_cast<int>(bookmarks::BookmarkBarVisibilityState::kAlwaysHide)) {
+    auto* visibility = prefs->FindPreference(
+        bookmarks::prefs::kBookmarkBarVisibilityState);
+    if ((browseros::UsesNewLook(prefs) && visibility->IsDefaultValue()) ||
+        visibility->GetValue()->GetInt() ==
+            static_cast<int>(bookmarks::BookmarkBarVisibilityState::kAlwaysHide)) {
       return false;
     }
   } else {
-    if (prefs->IsManagedPreference(bookmarks::prefs::kShowBookmarkBar) &&
-        !prefs->GetBoolean(bookmarks::prefs::kShowBookmarkBar)) {
+    if (browseros::UsesNewLook(prefs) ||
+        (prefs->IsManagedPreference(bookmarks::prefs::kShowBookmarkBar) &&
+         !prefs->GetBoolean(bookmarks::prefs::kShowBookmarkBar))) {
       return false;
     }
