diff --git a/chrome/browser/ui/views/tabs/tab/tab_icon.h b/chrome/browser/ui/views/tabs/tab/tab_icon.h
index 3721a21eae5453d5a6512bd7a5e3ecafb0ab8ceb..8f99b814448cf7e49a61d05fad50d03dba329d7b 100644
--- a/chrome/browser/ui/views/tabs/tab/tab_icon.h
+++ b/chrome/browser/ui/views/tabs/tab/tab_icon.h
@@ -5,6 +5,8 @@
 #ifndef CHROME_BROWSER_UI_VIEWS_TABS_TAB_TAB_ICON_H_
 #define CHROME_BROWSER_UI_VIEWS_TABS_TAB_TAB_ICON_H_

+#include <memory>
+
 #include "base/gtest_prod_util.h"
 #include "base/memory/raw_ptr.h"
 #include "base/time/time.h"
@@ -26,6 +28,10 @@ namespace base {
 class TickClock;
 }

+namespace content {
+class WebContents;
+}
+
 namespace tabs {
 struct TabData;
 }
@@ -61,8 +67,12 @@ class TabIcon : public views::View, public views::AnimationDelegateViews {
   // used to render the tab icon.
   void SetData(const tabs::TabData& data);

+  // Only expanded Roo pinned tiles use the page's large site artwork.
+  void SetPinnedTileContents(content::WebContents* contents);
+
   // Sets whether this tab is currently active.
   void SetActiveState(bool is_active);
+  void SetFaviconColors(SkColor foreground, SkColor background);

   // Enables or disables the given attention type. The attention indicator
   // will be shown as long as any of the types are enabled.
@@ -95,6 +105,7 @@ class TabIcon : public views::View, public views::AnimationDelegateViews {

  protected:
   class CrashAnimation;
+  class PinnedTileIcon;
   friend CrashAnimation;
   friend class TabTest;
   FRIEND_TEST_ALL_PREFIXES(TabTest, DiscardIndicatorResponsiveness);
@@ -159,6 +170,8 @@ class TabIcon : public views::View, public views::AnimationDelegateViews {

   // Updates the themed favicon if necessary.
   void UpdateThemedFavicon();
+  SkColor GetFaviconForeground() const;
+  SkColor GetFaviconBackground() const;

   // The view used to render the compositor-driven throbber. When active, this
   // child view's layer handles the rotation via a transform animation,
@@ -168,6 +181,8 @@ class TabIcon : public views::View, public views::AnimationDelegateViews {
   raw_ptr<const base::TickClock> clock_;

   ui::ImageModel favicon_;
+  std::u16string site_monogram_;
+  std::unique_ptr<PinnedTileIcon> pinned_tile_icon_;
   bool should_themify_favicon_ = false;
   tabs::TabNetworkState network_state_ = tabs::TabNetworkState::kNone;
   bool crashed_ = false;
@@ -184,6 +199,8 @@ class TabIcon : public views::View, public views::AnimationDelegateViews {
   // cached here. If this isNull(), then there is no theming and favicon_
   // should be used.
   gfx::ImageSkia themed_favicon_;
+  SkColor favicon_foreground_ = SK_ColorTRANSPARENT;
+  SkColor favicon_background_ = SK_ColorTRANSPARENT;

   // May be different than is_crashed when the crashed icon is animating in.
   bool should_display_crashed_favicon_ = false;
