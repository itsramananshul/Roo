diff --git a/chrome/browser/ui/views/tabs/common/tab_group_header_view.h b/chrome/browser/ui/views/tabs/common/tab_group_header_view.h
index 29caf0cd7f2aabe7ce265ae5c463fbc104a89e63..da98a16a0392e380aeecea3f325e0e1b54585bf6 100644
--- a/chrome/browser/ui/views/tabs/common/tab_group_header_view.h
+++ b/chrome/browser/ui/views/tabs/common/tab_group_header_view.h
@@ -114,6 +114,7 @@ class TabGroupHeaderView : public views::FlexLayoutView,
   views::BubbleBorder::Arrow GetAnchorPosition() const override;

   void OnDataChanged(const tabs::TabGroupData& tab_group_data);
+  void SetUsesRooCard(bool value) { uses_roo_card_ = value; }

   tab_groups::TabGroupId group() const;

@@ -145,6 +146,7 @@ class TabGroupHeaderView : public views::FlexLayoutView,
   tab_groups::TabGroupVisualData tab_group_visual_data_;
   bool needs_attention_ = false;
   bool is_shared_ = false;
+  bool uses_roo_card_ = false;

   // The sync icon that is displayed in the tab group header of saved groups in
   // the tabstrip.
