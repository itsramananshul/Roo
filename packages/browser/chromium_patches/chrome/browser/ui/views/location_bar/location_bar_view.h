diff --git a/chrome/browser/ui/views/location_bar/location_bar_view.h b/chrome/browser/ui/views/location_bar/location_bar_view.h
index dc2ea8c236d03c89dfce8b21095906540370434f..23dd44a3ebe202ebb33acb37095928d814321092 100644
--- a/chrome/browser/ui/views/location_bar/location_bar_view.h
+++ b/chrome/browser/ui/views/location_bar/location_bar_view.h
@@ -149,7 +149,8 @@ class LocationBarView
       gfx::Size size,
       SkBlendMode blend_mode = SkBlendMode::kSrcOver,
       bool antialias = true,
-      bool should_border_scale = false);
+      bool should_border_scale = false,
+      std::optional<int> radius_override = std::nullopt);

   // Returns the delegate.
   Delegate* delegate() const { return delegate_; }
@@ -352,6 +353,8 @@ class LocationBarView
   gfx::Rect GetLocalBoundsWithoutEndcaps() const;

   // Updates the background on a theme change, or dropdown state change.
+  bool UsesRooAddressMetrics() const;
+  int GetAddressHeight() const;
   void RefreshBackground();

   // Updates the visibility state of the content setting icons to reflect what
@@ -593,6 +596,9 @@ class LocationBarView

   // An [x] that appears in touch mode (when the OSK is visible) and allows the
   // user to clear all text.
+  raw_ptr<views::Label> roo_page_label_ = nullptr;
+  raw_ptr<views::ImageButton> roo_copy_link_ = nullptr;
+  raw_ptr<views::ImageButton> roo_more_actions_ = nullptr;
   raw_ptr<views::ImageButton> clear_all_button_ = nullptr;

   // A label to show the AI Mode hint text.
