diff --git a/chrome/browser/ui/views/location_bar/location_bar_view.h b/chrome/browser/ui/views/location_bar/location_bar_view.h
index dc2ea8c236d03c89dfce8b21095906540370434f..7c568f5dbba94572b5cb68b210d5a72626c58d36 100644
--- a/chrome/browser/ui/views/location_bar/location_bar_view.h
+++ b/chrome/browser/ui/views/location_bar/location_bar_view.h
@@ -593,6 +593,9 @@ class LocationBarView

   // An [x] that appears in touch mode (when the OSK is visible) and allows the
   // user to clear all text.
+  raw_ptr<views::Label> roo_page_label_ = nullptr;
+  raw_ptr<views::ImageButton> roo_copy_link_ = nullptr;
+  raw_ptr<views::ImageButton> roo_more_actions_ = nullptr;
   raw_ptr<views::ImageButton> clear_all_button_ = nullptr;

   // A label to show the AI Mode hint text.
