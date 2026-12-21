diff --git a/chrome/browser/ui/views/tabs/common/tab_view.h b/chrome/browser/ui/views/tabs/common/tab_view.h
index 70443037e2b8d5f68982a9de5e9f230d440211f2..8933a7866fde482104493c083e05032cc8b7943c 100644
--- a/chrome/browser/ui/views/tabs/common/tab_view.h
+++ b/chrome/browser/ui/views/tabs/common/tab_view.h
@@ -186,2 +186,3 @@ class TabView : public views::View,
   void UpdateColors();
+  void UpdatePinnedTileIcon();
   void UpdateContrastRatioValues();
