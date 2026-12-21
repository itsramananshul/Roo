diff --git a/chrome/browser/ui/views/tabs/tab/tab_icon.cc b/chrome/browser/ui/views/tabs/tab/tab_icon.cc
index 496a254fc9e4943b14e918a63eedb936e6644310..6a43419e945e1ef4e01042b08d212860b82b2297 100644
--- a/chrome/browser/ui/views/tabs/tab/tab_icon.cc
+++ b/chrome/browser/ui/views/tabs/tab/tab_icon.cc
@@ -5,13 +5,27 @@
 #include "chrome/browser/ui/views/tabs/tab/tab_icon.h"

+#include <algorithm>
+#include <array>
+#include <functional>
+#include <string_view>
+#include <utility>
+
 #include "base/check.h"
+#include "base/containers/flat_set.h"
+#include "base/functional/bind.h"
 #include "base/i18n/rtl.h"
 #include "base/memory/raw_ptr.h"
+#include "base/memory/raw_ref.h"
+#include "base/memory/weak_ptr.h"
+#include "base/strings/string_util.h"
+#include "base/task/cancelable_task_tracker.h"
 #include "base/metrics/histogram_functions.h"
 #include "base/time/default_tick_clock.h"
 #include "base/time/time.h"
 #include "base/trace_event/trace_event.h"
+#include "cc/paint/paint_image_builder.h"
 #include "chrome/browser/browser_process.h"
 #include "chrome/browser/favicon/favicon_utils.h"
+#include "chrome/browser/favicon/large_icon_service_factory.h"
 #include "chrome/browser/ui/browser_element_identifiers.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
@@ -24,8 +38,19 @@
 #include "chrome/browser/ui/user_education/browser_user_education_interface.h"
 #include "chrome/browser/ui/views/dotted_icon.h"
+#include "components/favicon/core/large_icon_service.h"
+#include "components/favicon_base/favicon_types.h"
 #include "components/feature_engagement/public/feature_constants.h"
 #include "components/grit/components_scaled_resources.h"
 #include "components/performance_manager/public/user_tuning/prefs.h"
 #include "components/prefs/pref_service.h"
+#include "content/public/browser/page.h"
+#include "content/public/browser/render_frame_host.h"
+#include "content/public/browser/web_contents.h"
+#include "content/public/browser/web_contents_observer.h"
+#include "third_party/blink/public/mojom/favicon/favicon_url.mojom.h"
+#include "third_party/blink/public/mojom/manifest/manifest.mojom.h"
+#include "third_party/skia/include/core/SkCanvas.h"
+#include "third_party/skia/include/core/SkImage.h"
+#include "third_party/skia/include/core/SkSamplingOptions.h"
 #include "ui/base/metadata/metadata_impl_macros.h"
 #include "ui/base/resource/resource_bundle.h"
@@ -42,4 +67,6 @@
 #include "ui/gfx/canvas.h"
 #include "ui/gfx/favicon_size.h"
+#include "ui/gfx/font_list.h"
+#include "ui/gfx/geometry/skia_conversions.h"
 #include "ui/gfx/geometry/transform_util.h"
 #include "ui/gfx/image/image_skia_operations.h"
@@ -98,4 +125,251 @@ DEFINE_CUSTOM_ELEMENT_EVENT_TYPE(kDiscardAnimationFinishes);

 // Helper class that manages the favicon crash animation.
+// Artwork for the expanded pinned grid. Regular tab favicons can be padded or
+// scaled by the favicon driver. Download these candidates at their original
+// size so a 16 px source is never mistaken for a higher-resolution image.
+class TabIcon::PinnedTileIcon : public content::WebContentsObserver {
+ public:
+  PinnedTileIcon(TabIcon& host, content::WebContents* contents)
+      : content::WebContentsObserver(contents), host_(host) {
+    Refresh();
+  }
+
+  bool IsSite() const {
+    return web_contents() &&
+           web_contents()->GetLastCommittedURL().SchemeIsHTTPOrHTTPS();
+  }
+
+  void Paint(gfx::Canvas* canvas, gfx::Rect bounds) const {
+    if (bounds.IsEmpty()) {
+      return;
+    }
+    for (const auto& icon : images_) {
+      if (!icon) {
+        continue;
+      }
+      const auto size = gfx::ScaleToRoundedSize(
+          gfx::Size(icon.width(), icon.height()),
+          static_cast<float>(bounds.width()) /
+              std::max(icon.width(), icon.height()));
+      bounds.ClampToCenteredSize(size);
+      canvas->sk_canvas()->drawImageRect(
+          icon, SkRect::MakeWH(icon.width(), icon.height()),
+          gfx::RectToSkRect(bounds), SkSamplingOptions(SkFilterMode::kLinear),
+          nullptr, SkCanvas::kStrict_SrcRectConstraint);
+      return;
+    }
+
+    // A vector monogram stays legible at every display scale.
+    const auto* colors = host_->GetColorProvider();
+    if (!colors) {
+      return;
+    }
+    cc::PaintFlags flags;
+    flags.setAntiAlias(true);
+    flags.setColor(colors->GetColor(ui::kColorSysSurfaceVariant));
+    canvas->DrawRoundRect(bounds, 5, flags);
+    const gfx::FontList default_font;
+    const auto font = default_font.Derive(
+        12 - default_font.GetFontSize(), gfx::Font::NORMAL,
+        gfx::Font::Weight::SEMIBOLD);
+    canvas->DrawStringRectWithFlags(
+        monogram_, font, colors->GetColor(ui::kColorSysOnSurfaceVariant), bounds,
+        gfx::Canvas::TEXT_ALIGN_CENTER);
+  }
+
+ private:
+  // Earlier sources win. Within each source, take the highest-resolution
+  // available image. The final slot is the browser's local large-icon cache.
+  enum Source { kSiteArtwork, kFavicon, kLargeIconCache, kSourceCount };
+  static constexpr int kMinSiteIconPixels = 32;
+  static constexpr int kMaxDecodedIconPixels = 128;
+  static constexpr int kMinCachedIconPixels = 48;
+  static constexpr size_t kMaxCandidatesPerSource = 8;
+
+  using Candidate = std::pair<GURL, int>;
+
+  Candidate MakeCandidate(const GURL& url,
+                          const std::vector<gfx::Size>& sizes) {
+    int best_size = 0;
+    for (const auto& size : sizes) {
+      // An empty declared size is the HTML "any" token for scalable art.
+      const int pixels = size.IsEmpty() ? kMaxDecodedIconPixels
+                                       : std::min(size.width(), size.height());
+      best_size = std::max(best_size, pixels);
+    }
+    return {url, best_size};
+  }
+
+  void RequestCandidates(Source source, std::vector<Candidate> candidates) {
+    std::ranges::stable_sort(candidates, std::greater<>(), &Candidate::second);
+    for (const auto& [url, declared_size] : candidates) {
+      RequestIcon(source, url);
+    }
+  }
+
+  void Reset() {
+    callbacks_.InvalidateWeakPtrs();
+    cache_task_.TryCancelAll();
+    images_ = {};
+    requested_ = {};
+    requested_manifest_ = GURL();
+    requested_cache_ = false;
+  }
+
+  void PrimaryPageChanged(content::Page&) override {
+    Reset();
+    Refresh();
+    host_->SchedulePaint();
+  }
+
+  void WebContentsDestroyed() override {
+    Reset();
+    Observe(nullptr);
+  }
+
+  void DocumentOnLoadCompletedInPrimaryMainFrame() override { Refresh(); }
+
+  void DidUpdateFaviconURL(
+      content::RenderFrameHost* frame,
+      const std::vector<blink::mojom::FaviconURLPtr>& candidates,
+      blink::mojom::FaviconUpdateReason reason) override {
+    if (frame == web_contents()->GetPrimaryMainFrame()) {
+      Refresh();
+    }
+  }
+
+  void DidUpdateWebManifestURL(content::RenderFrameHost* frame,
+                               const GURL& url) override {
+    if (frame == web_contents()->GetPrimaryMainFrame()) {
+      Refresh();
+    }
+  }
+
+  void Refresh() {
+    const auto& page_url = web_contents()->GetLastCommittedURL();
+    std::string_view host = page_url.host();
+    if (base::StartsWith(host, "www.")) {
+      host.remove_prefix(4);
+    }
+    monogram_ = host.empty() || !base::IsAsciiAlphaNumeric(host.front())
+                    ? u"R"
+                    : std::u16string(1, base::ToUpperASCII(host.front()));
+
+    if (!page_url.SchemeIsHTTPOrHTTPS()) {
+      return;
+    }
+
+    auto& page = web_contents()->GetPrimaryPage();
+    const auto manifest_url = page.GetManifestUrl().value_or(GURL());
+    if (manifest_url.is_valid() && manifest_url != requested_manifest_) {
+      requested_manifest_ = manifest_url;
+      page.GetManifest(base::BindOnce(&PinnedTileIcon::OnManifest,
+                                      callbacks_.GetWeakPtr()));
+    }
+
+    std::vector<Candidate> touch_icons;
+    std::vector<Candidate> favicons;
+    for (const auto& icon : web_contents()->GetFaviconURLs()) {
+      using blink::mojom::FaviconIconType;
+      switch (icon->icon_type) {
+        case FaviconIconType::kTouchIcon:
+        case FaviconIconType::kTouchPrecomposedIcon:
+          touch_icons.push_back(MakeCandidate(icon->icon_url, icon->icon_sizes));
+          break;
+        case FaviconIconType::kFavicon:
+          favicons.push_back(MakeCandidate(icon->icon_url, icon->icon_sizes));
+          break;
+        default:
+          break;
+      }
+    }
+
+    RequestCandidates(kSiteArtwork, std::move(touch_icons));
+    RequestCandidates(kFavicon, std::move(favicons));
+
+    // The small-tab favicon cache can contain a 32 px representation
+    // synthesized from a 16 px icon. Require a genuinely larger cached asset.
+    auto* service = LargeIconServiceFactory::GetForBrowserContext(
+        web_contents()->GetBrowserContext());
+    if (service && !requested_cache_) {
+      requested_cache_ = true;
+      service->GetLargeIconImageOrFallbackStyleForPageUrl(
+          page_url, kMinCachedIconPixels, /*desired_size_in_pixel=*/0,
+          base::BindOnce(&PinnedTileIcon::OnCachedIcon, callbacks_.GetWeakPtr()),
+          &cache_task_);
+    }
+  }
+
+  void OnManifest(blink::mojom::ManifestRequestResult result,
+                  const GURL& url,
+                  blink::mojom::ManifestPtr manifest) {
+    if (url != requested_manifest_ || !manifest) {
+      return;
+    }
+    std::vector<Candidate> candidates;
+    for (const auto& icon : manifest->icons) {
+      candidates.push_back(MakeCandidate(icon.src, icon.sizes));
+    }
+    RequestCandidates(kSiteArtwork, std::move(candidates));
+  }
+
+  void RequestIcon(Source source, const GURL& url) {
+    if ((!url.SchemeIsHTTPOrHTTPS() && !url.SchemeIs("data")) ||
+        requested_[source].size() >= kMaxCandidatesPerSource ||
+        !requested_[source].insert(url).second) {
+      return;
+    }
+    web_contents()->DownloadImage(
+        url, /*is_favicon=*/true,
+        gfx::Size(kMaxDecodedIconPixels, kMaxDecodedIconPixels),
+        kMaxDecodedIconPixels, /*bypass_cache=*/false,
+        base::BindOnce(&PinnedTileIcon::OnIcon, callbacks_.GetWeakPtr(), source));
+  }
+
+  void OnIcon(Source source,
+              int id,
+              int http_status,
+              const GURL& url,
+              const std::vector<SkBitmap>& bitmaps,
+              const std::vector<gfx::Size>& original_sizes) {
+    for (size_t i = 0; i < bitmaps.size(); ++i) {
+      if (std::min(original_sizes[i].width(), original_sizes[i].height()) >=
+          kMinSiteIconPixels) {
+        AcceptIcon(source, bitmaps[i]);
+      }
+    }
+  }
+
+  void OnCachedIcon(const favicon_base::LargeIconImageResult& result) {
+    if (!result.image.IsEmpty()) {
+      AcceptIcon(kLargeIconCache, *result.image.ToSkBitmap());
+    }
+  }
+
+  void AcceptIcon(Source source, const SkBitmap& bitmap) {
+    const auto quality = std::min(bitmap.width(), bitmap.height());
+    const auto& previous = images_[source];
+    if (quality < kMinSiteIconPixels ||
+        (previous && quality <= std::min(previous.width(), previous.height()))) {
+      return;
+    }
+    images_[source] =
+        cc::PaintImageBuilder::WithDefault()
+            .set_id(cc::PaintImage::GetNextId())
+            .set_image(bitmap.asImage(), cc::PaintImage::GetNextContentId())
+            .TakePaintImage();
+    host_->SchedulePaint();
+  }
+
+  const raw_ref<TabIcon> host_;
+  std::array<cc::PaintImage, kSourceCount> images_;
+  std::array<base::flat_set<GURL>, kSourceCount> requested_;
+  GURL requested_manifest_;
+  bool requested_cache_ = false;
+  std::u16string monogram_ = u"R";
+  base::CancelableTaskTracker cache_task_;
+  base::WeakPtrFactory<PinnedTileIcon> callbacks_{this};
+};
+
 class TabIcon::CrashAnimation : public gfx::LinearAnimation,
                                 public gfx::AnimationDelegate {
@@ -155,4 +429,18 @@ TabIcon::TabIcon()
 TabIcon::~TabIcon() = default;

+void TabIcon::SetPinnedTileContents(content::WebContents* contents) {
+  if (!contents) {
+    if (pinned_tile_icon_) {
+      pinned_tile_icon_.reset();
+      SchedulePaint();
+    }
+    return;
+  }
+  if (!pinned_tile_icon_ || pinned_tile_icon_->web_contents() != contents) {
+    pinned_tile_icon_ = std::make_unique<PinnedTileIcon>(*this, contents);
+    SchedulePaint();
+  }
+}
+
 void TabIcon::SetData(const tabs::TabData& data) {
   const bool was_showing_load = GetShowingLoadingAnimation();
@@ -267,4 +555,14 @@ void TabIcon::OnDiscardRingTreatmentEnabledChanged() {

 void TabIcon::OnPaint(gfx::Canvas* canvas) {
+  if (pinned_tile_icon_ && pinned_tile_icon_->IsSite() &&
+      !GetShowingLoadingAnimation() &&
+      !GetShowingAttentionIndicator() && !was_discard_indicator_shown_ &&
+      !should_display_crashed_favicon_) {
+    gfx::Rect bounds = GetLocalBounds();
+    bounds.ClampToCenteredSize(gfx::Size(22, 22));
+    pinned_tile_icon_->Paint(canvas, bounds);
+    return;
+  }
+
   // Compute the bounds adjusted for the hiding fraction.
   gfx::Rect contents_bounds = GetContentsBounds();
