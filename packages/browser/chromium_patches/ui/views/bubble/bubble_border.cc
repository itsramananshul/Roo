diff --git a/ui/views/bubble/bubble_border.cc b/ui/views/bubble/bubble_border.cc
index 992454f726fa7c484be1519edecee2ea30bce862..c50c017d933f7942ef765465e4f30d8339c4285b 100644
--- a/ui/views/bubble/bubble_border.cc
+++ b/ui/views/bubble/bubble_border.cc
@@ -58,6 +58,9 @@ ui::Shadow::ElevationToColorsMap ShadowElevationToColorsMap(
   if (color_provider) {
     switch (shadow) {
       case BubbleBorder::Shadow::STANDARD_SHADOW:
+#if BUILDFLAG(IS_WIN)
+      case BubbleBorder::Shadow::DIALOG_SHADOW:
+#endif
         colors_map[3] = ui::Shadow::ElevationColors{
             .key_color = color_provider->GetColor(
                 ui::kColorShadowValueKeyShadowElevationThree),
@@ -167,6 +170,9 @@ const gfx::ShadowValues& GetShadowValues(
                                         : shadow_colors_map[kDefaultShadowType];
     switch (shadow_type) {
       case BubbleBorder::Shadow::STANDARD_SHADOW:
+#if BUILDFLAG(IS_WIN)
+      case BubbleBorder::Shadow::DIALOG_SHADOW:
+#endif
         shadows = gfx::ShadowValue::MakeShadowValues(
             elevation.value(), key_ambient_colors.key_color,
             key_ambient_colors.ambient_color);
@@ -213,8 +219,20 @@ const gfx::ShadowValues& GetShadowValues(
 bool ShouldDrawStrokeForArgs(const std::optional<bool>& draw_border_stroke,
                              const std::optional<int>& elevation,
                              BubbleBorder::Shadow shadow_type) {
-  return draw_border_stroke.value_or(!elevation.has_value() &&
-                                     shadow_type != BubbleBorder::NO_SHADOW);
+  if (draw_border_stroke.has_value()) {
+    return *draw_border_stroke;
+  }
+#if BUILDFLAG(IS_WIN)
+  // Match macOS, where DIALOG_SHADOW is NO_SHADOW and therefore never draws a
+  // border stroke. Windows still draws the bubble shadow via STANDARD_SHADOW
+  // behavior, but without the 1 px kColorBubbleBorder outline. Bubbles with a
+  // visible arrow keep the stroke, matching the STANDARD_SHADOW that macOS
+  // uses for help bubbles with arrows.
+  if (shadow_type == BubbleBorder::DIALOG_SHADOW) {
+    return false;
+  }
+#endif
+  return !elevation.has_value() && shadow_type != BubbleBorder::NO_SHADOW;
 }
 
 const cc::PaintFlags& GetBorderAndShadowFlags(
@@ -480,13 +498,23 @@ gfx::Insets BubbleBorder::GetInsets() const {
   }
   gfx::Insets insets;
 
+  std::optional<bool> draw_border_stroke = draw_border_stroke_;
+#if BUILDFLAG(IS_WIN)
+  if (!draw_border_stroke.has_value() && shadow_ == DIALOG_SHADOW) {
+    draw_border_stroke = visible_arrow_;
+  }
+#endif
+
   switch (shadow_) {
     case STANDARD_SHADOW:
+#if BUILDFLAG(IS_WIN)
+    case DIALOG_SHADOW:
+#endif
 #if BUILDFLAG(IS_CHROMEOS)
     case CHROMEOS_SYSTEM_UI_SHADOW:
 #endif
       insets = GetBorderAndShadowInsets(md_shadow_elevation_,
-                                        draw_border_stroke_, shadow_);
+                                        draw_border_stroke, shadow_);
       break;
     default:
       break;
@@ -684,7 +712,13 @@ SkRRect BubbleBorder::GetClientRect(const View& view) const {
 }
 
 bool BubbleBorder::ShouldDrawStroke() const {
-  return ShouldDrawStrokeForArgs(draw_border_stroke_, md_shadow_elevation_,
+  std::optional<bool> draw_border_stroke = draw_border_stroke_;
+#if BUILDFLAG(IS_WIN)
+  if (!draw_border_stroke.has_value() && shadow_ == DIALOG_SHADOW) {
+    draw_border_stroke = visible_arrow_;
+  }
+#endif
+  return ShouldDrawStrokeForArgs(draw_border_stroke, md_shadow_elevation_,
                                  shadow_);
 }
 
