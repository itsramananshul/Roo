diff --git a/components/ui_devtools/views/view_element.cc b/components/ui_devtools/views/view_element.cc
index 363a281ba3bc4b11f57c3e7f9564aecaa4e242e0..f4b9dcf9b1bc6cd9d26c6b412077ec4d3ffeab4a 100644
--- a/components/ui_devtools/views/view_element.cc
+++ b/components/ui_devtools/views/view_element.cc
@@ -6,17 +6,24 @@

 #include <algorithm>

+#include "base/base64.h"
+#include "base/feature_list.h"
 #include "base/strings/strcat.h"
 #include "base/strings/string_split.h"
 #include "base/strings/string_util.h"
 #include "base/strings/utf_string_conversions.h"
 #include "components/ui_devtools/protocol.h"
+#include "components/ui_devtools/ui_devtools_features.h"
 #include "components/ui_devtools/ui_element_delegate.h"
 #include "components/ui_devtools/views/devtools_event_util.h"
 #include "components/ui_devtools/views/element_utility.h"
+#include "third_party/skia/include/core/SkBitmap.h"
+#include "third_party/skia/include/core/SkCanvas.h"
 #include "ui/base/interaction/element_tracker.h"
 #include "ui/base/metadata/base_type_conversion.h"
 #include "ui/base/metadata/metadata_types.h"
+#include "ui/compositor/canvas_painter.h"
+#include "ui/gfx/codec/png_codec.h"
 #include "ui/gfx/color_utils.h"
 #include "ui/views/background.h"
 #include "ui/views/border.h"
@@ -26,6 +33,8 @@
 #include "ui/views/layout/flex_layout_view.h"
 #include "ui/views/layout/layout_manager.h"
 #include "ui/views/layout/table_layout_view.h"
+#include "ui/views/paint_info.h"
+#include "ui/views/view_class_properties.h"
 #include "ui/views/view_utils.h"
 #include "ui/views/widget/widget.h"

@@ -85,6 +94,47 @@ int GetMouseWheelYOffset(const std::string& mouse_wheel_direction) {
   return 0;
 }

+// Paint() omits children backed by separate layers. Capture those layers as
+// well so offscreen bubbles include their client view and scrolled contents.
+constexpr int kMaxCaptureSide = 2048;
+
+bool IsCapturableSize(const gfx::Size& size) {
+  return !size.IsEmpty() && size.width() <= kMaxCaptureSide &&
+         size.height() <= kMaxCaptureSide;
+}
+
+void PaintView(views::View& view, SkBitmap& bitmap) {
+  ui::CanvasPainter painter(&bitmap, view.size(), 1.f, SK_ColorTRANSPARENT,
+                            false);
+  view.Paint(views::PaintInfo::CreateRootPaintInfo(painter.context(),
+                                                  view.size()));
+}
+
+void PaintViewLayers(views::View& root, views::View& parent,
+                     SkCanvas& canvas) {
+  for (views::View* child : parent.children()) {
+    if (!child->GetVisible()) {
+      continue;
+    }
+    if (child->layer() && IsCapturableSize(child->size())) {
+      gfx::Rect clip = child->GetVisibleBounds();
+      if (!clip.IsEmpty()) {
+        clip = views::View::ConvertRectToTarget(child, &root, clip);
+        gfx::Point origin;
+        views::View::ConvertPointToTarget(child, &root, &origin);
+        SkBitmap layer;
+        PaintView(*child, layer);
+        canvas.save();
+        canvas.clipRect(SkRect::MakeXYWH(clip.x(), clip.y(), clip.width(),
+                                         clip.height()));
+        canvas.drawImage(layer.asImage(), origin.x(), origin.y());
+        canvas.restore();
+      }
+    }
+    PaintViewLayers(root, *child, canvas);
+  }
+}
+
 }  // namespace

 ViewElement::ViewElement(views::View* view,
@@ -151,8 +201,16 @@ void ViewElement::SetBounds(const gfx::Rect& bounds) {

 std::vector<std::string> ViewElement::GetAttributes() const {
   // TODO(lgrey): Change name to class after updating tests.
-  return {"class", std::string(view_->GetClassName()), "name",
-          view_->GetObjectName()};
+  std::vector<std::string> attributes = {
+      "class", std::string(view_->GetClassName()), "name",
+      view_->GetObjectName()};
+  if (base::FeatureList::IsEnabled(kUIDebugToolsEnableSyntheticEvents)) {
+    attributes.insert(attributes.end(),
+                      {"identifier",
+                       view_->GetProperty(views::kElementIdentifierKey).GetName(),
+                       "visible", view_->IsDrawn() ? "true" : "false"});
+  }
+  return attributes;
 }

 std::pair<gfx::NativeWindow, gfx::Rect>
@@ -240,6 +298,24 @@ bool ViewElement::DispatchKeyEvent(protocol::DOM::KeyEvent* event) {
   return true;
 }

+bool ViewElement::CaptureView(std::string* data) {
+  if (!IsCapturableSize(view_->size()) || !view_->GetWidget() ||
+      !view_->IsDrawn()) {
+    return false;
+  }
+
+  SkBitmap bitmap;
+  PaintView(*view_, bitmap);
+  SkCanvas canvas(bitmap);
+  PaintViewLayers(*view_, *view_, canvas);
+  auto png = gfx::PNGCodec::EncodeBGRASkBitmap(bitmap, false);
+  if (!png) {
+    return false;
+  }
+  *data = base::Base64Encode(*png);
+  return true;
+}
+
 std::vector<UIElement::PropertyGroup> ViewElement::GetPropertyGroups() const {
   // 1. Common properties (Layer and metadata properties) from ancestor.
   std::vector<UIElement::PropertyGroup> groups =
