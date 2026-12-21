diff --git a/cc/layers/painted_scrollbar_layer_impl.cc b/cc/layers/painted_scrollbar_layer_impl.cc
index 0bf4ab582f03eede65e523a5019121048fd96cf9..484e732e72115815343f9200f911a42222464bc2 100644
--- a/cc/layers/painted_scrollbar_layer_impl.cc
+++ b/cc/layers/painted_scrollbar_layer_impl.cc
@@ -7,6 +7,7 @@
 #include <algorithm>

 #include "base/memory/ptr_util.h"
+#include "build/build_config.h"
 #include "cc/input/scrollbar.h"
 #include "cc/input/scrollbar_animation_controller.h"
 #include "cc/layers/layer.h"
@@ -87,7 +88,9 @@ void PaintedScrollbarLayerImpl::CopyPropertiesTo(LayerImpl* layer) const {
 }

 float PaintedScrollbarLayerImpl::OverlayScrollbarOpacity() const {
-  return IsFluentOverlayScrollbarEnabled() ? Opacity() : painted_opacity_;
+  return GetScrollbarAnimator() == LayerTreeSettings::AURA_OVERLAY
+             ? Opacity()
+             : painted_opacity_;
 }

 bool PaintedScrollbarLayerImpl::WillDraw(
@@ -510,6 +513,13 @@ bool PaintedScrollbarLayerImpl::IsThumbResizable() const {

 LayerTreeSettings::ScrollbarAnimator
 PaintedScrollbarLayerImpl::GetScrollbarAnimator() const {
+#if BUILDFLAG(IS_WIN)
+  // Windows can request a painted overlay for an individual page while the
+  // platform theme still uses classic scrollbars.
+  if (is_overlay_scrollbar() && !IsFluentOverlayScrollbarEnabled()) {
+    return LayerTreeSettings::AURA_OVERLAY;
+  }
+#endif
   return IsFluentOverlayScrollbarEnabled() ? LayerTreeSettings::AURA_OVERLAY
                                            : LayerTreeSettings::NO_ANIMATOR;
 }
