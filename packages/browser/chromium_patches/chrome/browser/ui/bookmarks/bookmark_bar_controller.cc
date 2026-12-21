diff --git a/chrome/browser/ui/bookmarks/bookmark_bar_controller.cc b/chrome/browser/ui/bookmarks/bookmark_bar_controller.cc
index 68287f6eb78bf85479a488bee3be414657db072a..aa5f05e09c1a844e35a9178fdc0be293cf3d1ef8 100644
--- a/chrome/browser/ui/bookmarks/bookmark_bar_controller.cc
+++ b/chrome/browser/ui/bookmarks/bookmark_bar_controller.cc
@@ -8,4 +8,5 @@
 #include "base/types/to_address.h"
 #include "chrome/browser/bookmarks/bookmark_model_factory.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/defaults.h"
 #include "chrome/browser/profiles/profile.h"
@@ -79,5 +80,19 @@ BookmarkBarController::BookmarkBarController(BrowserWindowInterface& browser,
   Profile* profile = browser_->GetProfile();
   PrefService* prefs = profile->GetPrefs();
+  // Seed Chromium's pref before this controller computes its initial state.
+  // Existing upstream user choices win; later BrowserOS setting changes
+  // explicitly update the upstream pref observed below. The window-scoped
+  // registrar removes this callback before the profile's prefs are destroyed.
+  browseros::SyncShowTabGroupsInBookmarkBarPref(prefs);
   pref_change_registrar_.Init(prefs);
+  pref_change_registrar_.Add(
+      browseros::prefs::kAppearanceLook,
+      base::BindRepeating(&BookmarkBarController::UpdateBookmarkBarState,
+                          base::Unretained(this),
+                          StateChangeReason::kPrefChange));
+  pref_change_registrar_.Add(
+      browseros::prefs::kShowTabGroupsInBookmarkBar,
+      base::BindRepeating(&browseros::ApplyShowTabGroupsInBookmarkBarPref,
+                          base::Unretained(prefs)));
   pref_change_registrar_.Add(
       bookmarks::prefs::kShowBookmarkBar,
@@ -246,5 +261,7 @@ bool BookmarkBarController::ShouldShowBookmarkBar() const {
   }

-  if (!browser_defaults::bookmarks_enabled) {
+  // A New window opens with a single toolbar. Explicit and contextual
+  // bookmark-bar requests above still show the bar.
+  if (!browser_defaults::bookmarks_enabled || browseros::UsesNewLook(prefs)) {
     return false;
   }
