diff --git a/chrome/browser/ui/views/tabs/tab/tab_icon.h b/chrome/browser/ui/views/tabs/tab/tab_icon.h
index 3721a21eae5453d5a6512bd7a5e3ecafb0ab8ceb..499a1c81c35fca94ff7fcbf47765cea9710ee485 100644
--- a/chrome/browser/ui/views/tabs/tab/tab_icon.h
+++ b/chrome/browser/ui/views/tabs/tab/tab_icon.h
@@ -7,2 +7,4 @@

+#include <memory>
+
 #include "base/gtest_prod_util.h"
@@ -28,2 +30,6 @@ class TickClock;

+namespace content {
+class WebContents;
+}
+
 namespace tabs {
@@ -63,2 +69,5 @@ class TabIcon : public views::View, public views::AnimationDelegateViews {

+  // Only expanded Roo pinned tiles use the page's large site artwork.
+  void SetPinnedTileContents(content::WebContents* contents);
+
   // Sets whether this tab is currently active.
@@ -97,2 +106,3 @@ class TabIcon : public views::View, public views::AnimationDelegateViews {
   class CrashAnimation;
+  class PinnedTileIcon;
   friend CrashAnimation;
@@ -170,2 +180,4 @@ class TabIcon : public views::View, public views::AnimationDelegateViews {
   ui::ImageModel favicon_;
+  std::u16string site_monogram_;
+  std::unique_ptr<PinnedTileIcon> pinned_tile_icon_;
   bool should_themify_favicon_ = false;
