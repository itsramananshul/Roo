diff --git a/cc/trees/layer_tree_impl.cc b/cc/trees/layer_tree_impl.cc
index 18886a903ccbf814f97e96d187290601d1f6b8f1..9055c78ab03e72f36c5a99da42ca1894c2521b34 100644
--- a/cc/trees/layer_tree_impl.cc
+++ b/cc/trees/layer_tree_impl.cc
@@ -2216,7 +2216,15 @@ LayerTreeImpl::CreateScrollbarAnimationController(ElementId scroll_element_id,
                                                   float initial_opacity) {
   base::TimeDelta fade_delay = settings().scrollbar_fade_delay;
   base::TimeDelta fade_duration = settings().scrollbar_fade_duration;
-  switch (settings().scrollbar_animator) {
+  auto animator = settings().scrollbar_animator;
+  for (const ScrollbarLayerImplBase* scrollbar :
+       ScrollbarsFor(scroll_element_id)) {
+    if (scrollbar->GetScrollbarAnimator() == LayerTreeSettings::AURA_OVERLAY) {
+      animator = LayerTreeSettings::AURA_OVERLAY;
+      break;
+    }
+  }
+  switch (animator) {
     case LayerTreeSettings::ANDROID_OVERLAY: {
       return ScrollbarAnimationController::
           CreateScrollbarAnimationControllerAndroid(
