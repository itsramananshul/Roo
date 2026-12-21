diff --git a/ui/views/bubble/bubble_frame_view.cc b/ui/views/bubble/bubble_frame_view.cc
index 512c5da68d289e8470acc0e6e217421671f320cc..08f0afd4cfdf2b6f1240aecbfbe4168b38869336 100644
--- a/ui/views/bubble/bubble_frame_view.cc
+++ b/ui/views/bubble/bubble_frame_view.cc
@@ -316,6 +316,9 @@ int BubbleFrameView::NonClientHitTest(const gfx::Point& point) {
 void BubbleFrameView::GetWindowMask(const gfx::Size& size,
                                     SkPath* window_mask) {
   if (bubble_border_->shadow() != BubbleBorder::STANDARD_SHADOW &&
+#if BUILDFLAG(IS_WIN)
+      bubble_border_->shadow() != BubbleBorder::DIALOG_SHADOW &&
+#endif
       bubble_border_->shadow() != BubbleBorder::NO_SHADOW) {
     return;
   }
