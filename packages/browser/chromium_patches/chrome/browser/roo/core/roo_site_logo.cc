diff --git a/chrome/browser/roo/core/roo_site_logo.cc b/chrome/browser/roo/core/roo_site_logo.cc
new file mode 100644
index 0000000000000000000000000000000000000000..897fcce81f3d4850729d4707ad071176b8361ab5
--- /dev/null
+++ b/chrome/browser/roo/core/roo_site_logo.cc
@@ -0,0 +1,206 @@
+// Copyright 2026 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/roo/core/roo_site_logo.h"
+
+#include <algorithm>
+#include <array>
+#include <cmath>
+#include <vector>
+
+#include "cc/paint/paint_flags.h"
+#include "third_party/skia/include/core/SkCanvas.h"
+#include "third_party/skia/include/core/SkColorFilter.h"
+#include "third_party/skia/include/core/SkImage.h"
+#include "third_party/skia/include/core/SkPaint.h"
+#include "third_party/skia/include/core/SkSamplingOptions.h"
+#include "ui/gfx/canvas.h"
+#include "ui/gfx/font_list.h"
+#include "ui/gfx/image/canvas_image_source.h"
+#include "ui/gfx/image/image_skia_rep.h"
+
+namespace browseros {
+namespace {
+
+constexpr int kMaxLogoPixels = 256;
+constexpr int kOpaque = 250;
+constexpr int kTransparent = 16;
+constexpr int kPlateTolerance = 24;
+
+int ColorDistance(SkColor a, SkColor b) {
+  return std::max({std::abs(static_cast<int>(SkColorGetR(a)) - static_cast<int>(SkColorGetR(b))),
+                   std::abs(static_cast<int>(SkColorGetG(a)) - static_cast<int>(SkColorGetG(b))),
+                   std::abs(static_cast<int>(SkColorGetB(a)) - static_cast<int>(SkColorGetB(b)))});
+}
+
+std::array<SkColor, 4> Corners(const SkBitmap& bitmap, int inset) {
+  const int right = bitmap.width() - 1 - inset;
+  const int bottom = bitmap.height() - 1 - inset;
+  return {bitmap.getColor(inset, inset), bitmap.getColor(right, inset),
+          bitmap.getColor(inset, bottom), bitmap.getColor(right, bottom)};
+}
+
+bool UniformPlate(const std::array<SkColor, 4>& corners) {
+  return std::ranges::all_of(corners, [&](SkColor color) {
+    return SkColorGetA(color) >= kOpaque &&
+           ColorDistance(color, corners.front()) <= kPlateTolerance;
+  });
+}
+
+class MonogramSource : public gfx::CanvasImageSource {
+ public:
+  MonogramSource(std::u16string_view text, SkColor color, int size)
+      : CanvasImageSource(gfx::Size(size, size)), text_(text), color_(color) {}
+
+  void Draw(gfx::Canvas* canvas) override {
+    const gfx::FontList font;
+    canvas->DrawStringRectWithFlags(
+        text_, font.Derive(std::max(9, size().height() * 2 / 3) -
+                               font.GetFontSize(),
+                           gfx::Font::NORMAL, gfx::Font::Weight::SEMIBOLD),
+        color_, gfx::Rect(size()), gfx::Canvas::TEXT_ALIGN_CENTER);
+  }
+
+ private:
+  const std::u16string text_;
+  const SkColor color_;
+};
+
+}  // namespace
+
+SiteLogo PrepareSiteLogo(const SkBitmap& source) {
+  const int width = source.width();
+  const int height = source.height();
+  if (width < 2 || height < 2 || width > kMaxLogoPixels ||
+      height > kMaxLogoPixels || source.drawsNothing()) {
+    return {};
+  }
+
+  auto corners = Corners(source, 0);
+  bool plate = UniformPlate(corners);
+  if (!plate && std::min(width, height) >= 12) {
+    // Rounded plates can have a small transparent margin at their corners.
+    corners = Corners(source, std::min(width, height) / 8);
+    const std::array<SkColor, 4> sides = {
+        source.getColor(width / 2, 0),
+        source.getColor(width / 2, height - 1),
+        source.getColor(0, height / 2),
+        source.getColor(width - 1, height / 2)};
+    const SkColor corner = corners.front();
+    plate = UniformPlate(corners) &&
+            std::ranges::all_of(sides, [corner](SkColor pixel) {
+              return SkColorGetA(pixel) >= kOpaque &&
+                     ColorDistance(pixel, corner) <= kPlateTolerance;
+            });
+  }
+
+  const int count = width * height;
+  std::vector<uint8_t> outside(count);
+  std::vector<int> pending;
+  const auto visit = [&](int x, int y) {
+    const int p = y * width + x;
+    const auto pixel = source.getColor(x, y);
+    if (!outside[p] &&
+        (SkColorGetA(pixel) <= kTransparent ||
+         (plate && ColorDistance(pixel, corners.front()) <= kPlateTolerance))) {
+      outside[p] = 1;
+      pending.push_back(p);
+    }
+  };
+  for (int x = 0; x < width; ++x) {
+    visit(x, 0);
+    visit(x, height - 1);
+  }
+  for (int y = 1; y + 1 < height; ++y) {
+    visit(0, y);
+    visit(width - 1, y);
+  }
+  for (size_t i = 0; i < pending.size(); ++i) {
+    const int x = pending[i] % width;
+    const int y = pending[i] / width;
+    if (x > 0) visit(x - 1, y);
+    if (x + 1 < width) visit(x + 1, y);
+    if (y > 0) visit(x, y - 1);
+    if (y + 1 < height) visit(x, y + 1);
+  }
+
+  // An image without edge-connected transparency is still a rectangular
+  // photo or badge. Avoid displaying it as site artwork.
+  if (pending.size() < static_cast<size_t>(std::max(2, count / 50))) {
+    return {};
+  }
+
+  SkIRect ink = SkIRect::MakeEmpty();
+  SkColor first = SK_ColorTRANSPARENT;
+  bool monochrome = true;
+  SkBitmap masked;
+  if (!masked.tryAllocN32Pixels(width, height)) {
+    return {};
+  }
+  masked.eraseColor(SK_ColorTRANSPARENT);
+  for (int y = 0; y < height; ++y) {
+    for (int x = 0; x < width; ++x) {
+      auto pixel = source.getColor(x, y);
+      if (outside[y * width + x] || SkColorGetA(pixel) <= kTransparent) {
+        continue;
+      }
+      if (first == SK_ColorTRANSPARENT) {
+        first = pixel;
+      }
+      monochrome &= ColorDistance(first, pixel) <= 32;
+      ink.join(SkIRect::MakeXYWH(x, y, 1, 1));
+      *masked.getAddr32(x, y) = SkPreMultiplyColor(pixel);
+    }
+  }
+
+  if (ink.width() < 2 || ink.height() < 2) {
+    return {};
+  }
+
+  SiteLogo result;
+  masked.extractSubset(&result.bitmap, ink);
+  result.bitmap.setImmutable();
+  result.native_alpha = !plate;
+  result.monochrome = monochrome;
+  return result;
+}
+
+gfx::ImageSkia CleanFavicon(const gfx::ImageSkia& source, SkColor color) {
+  gfx::ImageSkia result;
+  for (const auto& rep : source.image_reps()) {
+    auto logo = PrepareSiteLogo(rep.GetBitmap());
+    if (logo.bitmap.drawsNothing()) {
+      continue;
+    }
+    const int size = std::min(rep.pixel_width(), rep.pixel_height());
+    SkBitmap square;
+    if (!square.tryAllocN32Pixels(size, size)) {
+      continue;
+    }
+    square.eraseColor(SK_ColorTRANSPARENT);
+    SkCanvas canvas(square);
+    const float scale = static_cast<float>(size) /
+                        std::max(logo.bitmap.width(), logo.bitmap.height());
+    const float width = logo.bitmap.width() * scale;
+    const float height = logo.bitmap.height() * scale;
+    SkPaint paint;
+    if (logo.monochrome) {
+      paint.setColorFilter(SkColorFilters::Blend(color, SkBlendMode::kSrcIn));
+    }
+    canvas.drawImageRect(
+        logo.bitmap.asImage(),
+        SkRect::MakeXYWH((size - width) / 2, (size - height) / 2, width, height),
+        SkSamplingOptions(SkFilterMode::kLinear), &paint);
+    square.setImmutable();
+    result.AddRepresentation(gfx::ImageSkiaRep(square, rep.scale()));
+  }
+  return result;
+}
+
+gfx::ImageSkia SiteMonogram(std::u16string_view text, SkColor color, int size) {
+  return gfx::CanvasImageSource::MakeImageSkia<MonogramSource>(text, color,
+                                                              size);
+}
+
+}  // namespace browseros
