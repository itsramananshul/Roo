diff --git a/chrome/browser/roo/core/roo_site_logo.h b/chrome/browser/roo/core/roo_site_logo.h
new file mode 100644
index 0000000000000000000000000000000000000000..5503181c6a459638c9968b676b9011cd8cfdd990
--- /dev/null
+++ b/chrome/browser/roo/core/roo_site_logo.h
@@ -0,0 +1,33 @@
+// Copyright 2026 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_ROO_CORE_ROO_SITE_LOGO_H_
+#define CHROME_BROWSER_ROO_CORE_ROO_SITE_LOGO_H_
+
+#include <optional>
+#include <string_view>
+
+#include "third_party/skia/include/core/SkBitmap.h"
+#include "ui/gfx/image/image_skia.h"
+
+namespace browseros {
+
+struct SiteLogo {
+  SkBitmap bitmap;
+  bool native_alpha = false;
+  std::optional<SkColor> monochrome_ink;
+};
+
+SiteLogo PrepareSiteLogo(const SkBitmap& source);
+std::optional<SkColor> SiteLogoTint(std::optional<SkColor> monochrome_ink,
+                                   SkColor foreground,
+                                   SkColor background);
+gfx::ImageSkia CleanFavicon(const gfx::ImageSkia& source,
+                            SkColor foreground,
+                            SkColor background);
+gfx::ImageSkia SiteMonogram(std::u16string_view text, SkColor color, int size);
+
+}  // namespace browseros
+
+#endif  // CHROME_BROWSER_ROO_CORE_ROO_SITE_LOGO_H_
