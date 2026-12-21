diff --git a/ui/views/bubble/bubble_border_unittest.cc b/ui/views/bubble/bubble_border_unittest.cc
index b34b91feeb8c5b9c96550a1a44eb0155b90f218b..dbed0d264d3e856c62cb66b21c021aeee5f62f05 100644
--- a/ui/views/bubble/bubble_border_unittest.cc
+++ b/ui/views/bubble/bubble_border_unittest.cc
@@ -310,7 +310,12 @@ TEST_F(BubbleBorderTest, GetBoundsOriginTest) {
     EXPECT_EQ(kTotalSize, border.GetSizeForContentsSize(kContentSize));
 
     const int kStrokeWidth =
-        shadow == BubbleBorder::NO_SHADOW ? 0 : BubbleBorder::kStroke;
+#if BUILDFLAG(IS_WIN)
+        shadow == BubbleBorder::DIALOG_SHADOW ||
+#endif
+                shadow == BubbleBorder::NO_SHADOW
+            ? 0
+            : BubbleBorder::kStroke;
 
     const int kBorderedContentHeight =
         kContentSize.height() + (2 * kStrokeWidth);
