diff --git a/chrome/browser/roo/core/roo_site_logo.cc b/chrome/browser/roo/core/roo_site_logo.cc
new file mode 100644
index 0000000000000000000000000000000000000000..be37ea57c073ef95d8db634c677c23f4e1fe087f
--- /dev/null
+++ b/chrome/browser/roo/core/roo_site_logo.cc
@@ -0,0 +1,287 @@
+// Copyright 2026 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/roo/core/roo_site_logo.h"
+
+#include <algorithm>
+#include <array>
+#include <cmath>
+#include <numeric>
+#include <vector>
+
+#include "cc/paint/paint_flags.h"
+#include "third_party/skia/include/core/SkCanvas.h"
+#include "third_party/skia/include/core/SkColorFilter.h"
+#include "third_party/skia/include/core/SkImage.h"
+#include "third_party/skia/include/core/SkPaint.h"
+#include "third_party/skia/include/core/SkSamplingOptions.h"
+#include "ui/gfx/canvas.h"
+#include "ui/gfx/color_utils.h"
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
+constexpr int kNeutralChroma = 20;
+constexpr int kInkRange = 32;
+constexpr int kSingleInkPercent = 90;
+constexpr int kNeutralPlatePercent = 97;
+
+int ColorDistance(SkColor a, SkColor b) {
+  return std::max({std::abs(static_cast<int>(SkColorGetR(a)) - static_cast<int>(SkColorGetR(b))),
+                   std::abs(static_cast<int>(SkColorGetG(a)) - static_cast<int>(SkColorGetG(b))),
+                   std::abs(static_cast<int>(SkColorGetB(a)) - static_cast<int>(SkColorGetB(b)))});
+}
+
+bool HasNeutralHue(SkColor color) {
+  const auto channels = {SkColorGetR(color), SkColorGetG(color),
+                         SkColorGetB(color)};
+  return std::max(channels) - std::min(channels) <= kNeutralChroma;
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
+  const SkColor plate_color = corners.front();
+  const bool neutral_plate = plate && HasNeutralHue(plate_color);
+  const int count = width * height;
+  std::vector<uint8_t> outside(count);
+  std::vector<int> pending;
+  const auto visit = [&](int x, int y) {
+    const int p = y * width + x;
+    const auto pixel = source.getColor(x, y);
+    if (!outside[p] &&
+        (SkColorGetA(pixel) <= kTransparent ||
+         (plate && ColorDistance(pixel, plate_color) <= kPlateTolerance))) {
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
+  // Measure the body of the glyph after removing its plate. A few
+  // antialiased edge pixels can still contain the old plate color.
+  std::array<int, 256> neutral_coverage{};
+  int total_coverage = 0;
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
+      ink.join(SkIRect::MakeXYWH(x, y, 1, 1));
+      *masked.getAddr32(x, y) = SkPreMultiplyColor(pixel);
+      // The plate can also show through enclosed parts of the mark, such
+      // as the face of the Notion cube. Count those pixels as background.
+      if (neutral_plate &&
+          ColorDistance(pixel, plate_color) <= kPlateTolerance) {
+        continue;
+      }
+      const int alpha = SkColorGetA(pixel);
+      total_coverage += alpha;
+      if (HasNeutralHue(pixel)) {
+        const int tone =
+            (SkColorGetR(pixel) + SkColorGetG(pixel) + SkColorGetB(pixel)) / 3;
+        neutral_coverage[tone] += alpha;
+      }
+    }
+  }
+
+  if (ink.width() < 2 || ink.height() < 2) {
+    return {};
+  }
+
+  const int ink_tone = std::ranges::max_element(neutral_coverage) -
+                       neutral_coverage.begin();
+  int single_ink_coverage = 0;
+  for (int tone = std::max(0, ink_tone - kInkRange);
+       tone <= std::min(255, ink_tone + kInkRange); ++tone) {
+    single_ink_coverage += neutral_coverage[tone];
+  }
+
+  const int plate_contrast = ColorDistance(
+      SkColorSetRGB(ink_tone, ink_tone, ink_tone), plate_color);
+  // Once a neutral plate is identified, shades between its color and the
+  // foreground are opacity. Thin strokes are often mostly such pixels at
+  // favicon sizes, so use all neutral coverage when a plate can be removed.
+  const int neutral_total =
+      std::accumulate(neutral_coverage.begin(), neutral_coverage.end(), 0);
+  const bool monochrome =
+      total_coverage > 0 &&
+      (neutral_plate
+           ? plate_contrast > kPlateTolerance &&
+                 neutral_total * 100 >= total_coverage * kNeutralPlatePercent
+           : single_ink_coverage * 100 >= total_coverage * kSingleInkPercent);
+  if (monochrome && neutral_plate) {
+    for (int y = ink.top(); y < ink.bottom(); ++y) {
+      for (int x = ink.left(); x < ink.right(); ++x) {
+        const auto pixel = masked.getColor(x, y);
+        const int distance = ColorDistance(pixel, plate_color);
+        const int alpha = distance <= kPlateTolerance
+                              ? 0
+                              : SkColorGetA(pixel) *
+                                    std::min(distance, plate_contrast) /
+                                    plate_contrast;
+        *masked.getAddr32(x, y) =
+            SkPreMultiplyColor(
+                SkColorSetARGB(alpha, ink_tone, ink_tone, ink_tone));
+      }
+    }
+  }
+
+  SiteLogo result;
+  masked.extractSubset(&result.bitmap, ink);
+  result.bitmap.setImmutable();
+  result.native_alpha = !plate;
+  if (monochrome) {
+    result.monochrome_ink = SkColorSetRGB(ink_tone, ink_tone, ink_tone);
+  }
+  return result;
+}
+
+std::optional<SkColor> SiteLogoTint(std::optional<SkColor> monochrome_ink,
+                                   SkColor foreground,
+                                   SkColor background) {
+  if (!monochrome_ink ||
+      color_utils::GetContrastRatio(*monochrome_ink, background) >=
+          color_utils::kMinimumVisibleContrastRatio) {
+    return std::nullopt;
+  }
+  return foreground;
+}
+
+gfx::ImageSkia CleanFavicon(const gfx::ImageSkia& source,
+                            SkColor foreground,
+                            SkColor background) {
+  // Cached tab favicons can decode their image representations on first use.
+  source.EnsureRepsForSupportedScales();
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
+    if (const auto tint =
+            SiteLogoTint(logo.monochrome_ink, foreground, background)) {
+      paint.setColorFilter(SkColorFilters::Blend(*tint, SkBlendMode::kSrcIn));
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
