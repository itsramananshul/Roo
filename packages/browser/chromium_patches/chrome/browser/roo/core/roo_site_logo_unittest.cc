diff --git a/chrome/browser/roo/core/roo_site_logo_unittest.cc b/chrome/browser/roo/core/roo_site_logo_unittest.cc
new file mode 100644
index 0000000000000000000000000000000000000000..2c490685d82014ec3136773f79861612f25f189f
--- /dev/null
+++ b/chrome/browser/roo/core/roo_site_logo_unittest.cc
@@ -0,0 +1,87 @@
+// Copyright 2026 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/roo/core/roo_site_logo.h"
+
+#include <memory>
+
+#include "testing/gtest/include/gtest/gtest.h"
+#include "third_party/skia/include/core/SkColor.h"
+#include "ui/base/resource/resource_scale_factor.h"
+#include "ui/gfx/image/image_skia_rep.h"
+#include "ui/gfx/image/image_skia_source.h"
+
+namespace browseros {
+namespace {
+
+constexpr SkColor kDarkSurface = SkColorSetRGB(25, 26, 28);
+constexpr SkColor kLightSurface = SkColorSetRGB(246, 246, 247);
+constexpr SkColor kDarkInk = SkColorSetRGB(28, 28, 28);
+constexpr SkColor kLightInk = SkColorSetRGB(242, 242, 242);
+
+TEST(RooSiteLogoTest, TintsLowContrastMonochromeGlyphs) {
+  EXPECT_EQ(SiteLogoTint(kDarkInk, kLightInk, kDarkSurface), kLightInk);
+  EXPECT_EQ(SiteLogoTint(kLightInk, kDarkInk, kLightSurface), kDarkInk);
+  EXPECT_FALSE(SiteLogoTint(kDarkInk, kDarkInk, kLightSurface));
+  EXPECT_FALSE(SiteLogoTint(kLightInk, kLightInk, kDarkSurface));
+}
+
+TEST(RooSiteLogoTest, TreatsShadesOnNeutralPlatesAsGlyphCoverage) {
+  SkBitmap source;
+  source.allocN32Pixels(16, 16);
+  source.eraseColor(SK_ColorWHITE);
+  source.erase(kDarkInk, SkIRect::MakeXYWH(4, 4, 8, 8));
+  source.erase(SkColorSetRGB(120, 120, 120), SkIRect::MakeXYWH(4, 4, 1, 8));
+  source.erase(SK_ColorWHITE, SkIRect::MakeXYWH(6, 6, 4, 4));
+
+  const SiteLogo logo = PrepareSiteLogo(source);
+  ASSERT_FALSE(logo.bitmap.drawsNothing());
+  EXPECT_EQ(logo.monochrome_ink, kDarkInk);
+  EXPECT_EQ(SiteLogoTint(logo.monochrome_ink, kLightInk, kDarkSurface),
+            kLightInk);
+  EXPECT_FALSE(SiteLogoTint(logo.monochrome_ink, kDarkInk, kLightSurface));
+  EXPECT_EQ(SkColorGetA(logo.bitmap.getColor(2, 2)), 0U);
+  const auto edge_alpha = SkColorGetA(logo.bitmap.getColor(0, 0));
+  EXPECT_GT(edge_alpha, 0U);
+  EXPECT_LT(edge_alpha, 255U);
+}
+
+class LazyLogoSource : public gfx::ImageSkiaSource {
+ public:
+  gfx::ImageSkiaRep GetImageForScale(float scale) override {
+    SkBitmap bitmap;
+    bitmap.allocN32Pixels(16, 16);
+    bitmap.eraseColor(SK_ColorTRANSPARENT);
+    bitmap.erase(kDarkInk, SkIRect::MakeXYWH(4, 4, 8, 8));
+    return gfx::ImageSkiaRep(bitmap, scale);
+  }
+};
+
+TEST(RooSiteLogoTest, DecodesLazyCachedFaviconsBeforeCleaning) {
+  ui::test::ScopedSetSupportedResourceScaleFactors scales({ui::k100Percent});
+  const gfx::ImageSkia image(std::make_unique<LazyLogoSource>(),
+                            gfx::Size(16, 16));
+  ASSERT_TRUE(image.image_reps().empty());
+  const auto cleaned = CleanFavicon(image, kLightInk, kDarkSurface);
+  ASSERT_FALSE(cleaned.isNull());
+  EXPECT_EQ(cleaned.GetRepresentation(1.f).GetBitmap().getColor(8, 8),
+            kLightInk);
+}
+
+TEST(RooSiteLogoTest, PreservesColoredArtwork) {
+  SkBitmap source;
+  source.allocN32Pixels(16, 16);
+  source.eraseColor(SK_ColorTRANSPARENT);
+  constexpr SkColor kDarkGreen = SkColorSetRGB(10, 60, 20);
+  source.erase(kDarkGreen, SkIRect::MakeXYWH(4, 4, 8, 8));
+
+  const SiteLogo logo = PrepareSiteLogo(source);
+  ASSERT_FALSE(logo.bitmap.drawsNothing());
+  EXPECT_FALSE(logo.monochrome_ink);
+  EXPECT_FALSE(SiteLogoTint(logo.monochrome_ink, kLightInk, kDarkSurface));
+  EXPECT_EQ(logo.bitmap.getColor(4, 4), kDarkGreen);
+}
+
+}  // namespace
+}  // namespace browseros
