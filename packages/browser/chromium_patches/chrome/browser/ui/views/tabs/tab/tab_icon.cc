diff --git a/chrome/browser/ui/views/tabs/tab/tab_icon.cc b/chrome/browser/ui/views/tabs/tab/tab_icon.cc
index 496a254fc9e4943b14e918a63eedb936e6644310..0ecdb78a5d580139b3f7a710e566db95b223b88f 100644
--- a/chrome/browser/ui/views/tabs/tab/tab_icon.cc
+++ b/chrome/browser/ui/views/tabs/tab/tab_icon.cc
@@ -6,5 +6,18 @@

+#include <algorithm>
+#include <array>
+#include <functional>
+#include <optional>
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
@@ -13,4 +26,8 @@
 #include "base/trace_event/trace_event.h"
+#include "cc/paint/color_filter.h"
+#include "cc/paint/paint_image_builder.h"
 #include "chrome/browser/browser_process.h"
 #include "chrome/browser/favicon/favicon_utils.h"
+#include "chrome/browser/favicon/large_icon_service_factory.h"
+#include "chrome/browser/roo/core/roo_site_logo.h"
 #include "chrome/browser/ui/browser_element_identifiers.h"
@@ -25,2 +42,4 @@
 #include "chrome/browser/ui/views/dotted_icon.h"
+#include "components/favicon/core/large_icon_service.h"
+#include "components/favicon_base/favicon_types.h"
 #include "components/feature_engagement/public/feature_constants.h"
@@ -29,2 +48,11 @@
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
@@ -43,2 +71,4 @@
 #include "ui/gfx/favicon_size.h"
+#include "ui/gfx/font_list.h"
+#include "ui/gfx/geometry/skia_conversions.h"
 #include "ui/gfx/geometry/transform_util.h"
@@ -61,2 +91,50 @@ constexpr int kLoadingAnimationStrokeWidthDp = 2;

+std::u16string MonogramForSite(const GURL& url) {
+  std::string_view host = url.host();
+  if (base::StartsWith(host, "www.")) {
+    host.remove_prefix(4);
+  }
+  return host.empty() || !base::IsAsciiAlphaNumeric(host.front())
+             ? u"R"
+             : std::u16string(1, base::ToUpperASCII(host.front()));
+}
+
+// The public Workspace product pages can replace Calendar's and Gmail's
+// own favicon with the generic, low-resolution Google mark. Use the same
+// transparent product artwork as Roo's app picker as a local fallback.
+GURL WorkspaceProductMark(const GURL& url) {
+  if (!url.SchemeIsCryptographic() || url.host() != "workspace.google.com") {
+    return GURL();
+  }
+  auto path = url.path();
+  if (path.ends_with('/')) {
+    path.remove_suffix(1);
+  }
+  if (path.ends_with("/gmail")) {
+    return GURL(
+        "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmci"
+        "CmFyaWEtbGFiZWw9IkdtYWlsIiByb2xlPSJpbWciCnZpZXdCb3g9IjAgMCA1MTIgNTEyIj48cGF0aC"
+        "BkPSJtNzYgMTkwdjE3MXEwIDMwIDMwIDMwaDUyVjE5MCIgZmlsbD0iIzQyODVmNCIvPjxwYXRoIGQ9"
+        "Im0zNTQgMTkwdjIwMWg1MnEzMCAwIDMwLTMwVjE5MCIgZmlsbD0iIzM0YTg1MyIvPjxwYXRoIGQ9Im"
+        "0zNTAgMjU1VjE0OWwyOC0yMWMyNC0xOCA1OCAyIDU4IDMwdjMyIiBmaWxsPSIjZmJiYzA0Ii8+PHBh"
+        "dGggZD0ibTE1NCAyNDlWMTQzbDEwMiA3NyA5OC03NHYxMDZsLTk4IDc0IiBmaWxsPSIjZWE0MzM1Ii"
+        "8+PHBhdGggZD0ibTc2IDE5MHYtMzJjMC0yOSAzNC00OCA1OC0zMGwyNCAxOHYxMDYiIGZpbGw9IiNj"
+        "NTIyMWYiLz48L3N2Zz4=");
+  }
+  if (path.ends_with("/products/calendar")) {
+    return GURL(
+        "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmci"
+        "CmFyaWEtbGFiZWw9Ikdvb2dsZSBDYWxlbmRhciIgcm9sZT0iaW1nIgp2aWV3Qm94PSIwIDAgNTEyID"
+        "UxMiI+PHBhdGggZD0iTTEwMCAxMzVxMC0zNSAzNy0zNUgzNDB2NzRIMTc0VjM0MEgxMDAiIGZpbGw9"
+        "IiM0Mjg1ZjQiLz48cGF0aCBkPSJtMzM4IDEwMHY3Nmg3NHYtNDFxMC0zNS0zNS0zNSIgZmlsbD0iIz"
+        "E5NjdkMiIvPjxwYXRoIGQ9Im0xMDAgMzM4djM5cTAgMzUgMzUgMzVoNDF2LTc0IiBmaWxsPSIjMTg4"
+        "MDM4Ii8+PHBhdGggZD0iTTM0OCAzMzhIMTc0djc0SDMzOCIgZmlsbD0iIzM0YTg1MyIvPjxwYXRoIG"
+        "Q9Im0zMzggMzM5VjE3NGg3NFYzMzgiIGZpbGw9IiNmYmJjMDQiLz48cGF0aCBkPSJNMzM4IDQxMnYt"
+        "NzRoNzQiIGZpbGw9IiNlYTQzMzUiLz48cGF0aCBkPSJtMjA0IDIyOWEyNSAyMiAxIDExMjUgMjdoLT"
+        "kgOWEyNSAyMiAxIDExLTI1IDI3bTY2LTUyIDI3LTE5aDR2OTYiIHN0cm9rZT0iIzQyODVmNCIgc3Ry"
+        "b2tlLXdpZHRoPSIxNSIgZmlsbD0ibm9uZSIvPjwvc3ZnPg==");
+  }
+  return GURL();
+}
+
 bool NetworkStateIsAnimated(tabs::TabNetworkState network_state) {
@@ -99,2 +177,274 @@ DEFINE_CUSTOM_ELEMENT_EVENT_TYPE(kDiscardAnimationFinishes);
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
+    if (!host_->GetColorProvider()) {
+      return;
+    }
+    const SkColor ink = host_->GetFaviconForeground();
+    const SkColor background = host_->GetFaviconBackground();
+    for (const auto& [icon, quality, monochrome_ink] : images_) {
+      if (!icon) {
+        continue;
+      }
+      const auto size = gfx::ScaleToRoundedSize(
+          gfx::Size(icon.width(), icon.height()),
+          static_cast<float>(bounds.width()) /
+              std::max(icon.width(), icon.height()));
+      bounds.ClampToCenteredSize(size);
+      cc::PaintFlags flags;
+      if (const auto tint =
+              browseros::SiteLogoTint(monochrome_ink, ink, background)) {
+        flags.setColorFilter(
+            cc::ColorFilter::MakeBlend(SkColor4f::FromColor(*tint),
+                                       SkBlendMode::kSrcIn));
+      }
+      canvas->sk_canvas()->drawImageRect(
+          icon, SkRect::MakeWH(icon.width(), icon.height()),
+          gfx::RectToSkRect(bounds), SkSamplingOptions(SkFilterMode::kLinear),
+          &flags, SkCanvas::kStrict_SrcRectConstraint);
+      return;
+    }
+
+    canvas->DrawImageInt(
+        browseros::SiteMonogram(monogram_, ink, bounds.width()), bounds.x(),
+        bounds.y());
+  }
+
+ private:
+  enum Source {
+    kSvg,
+    kFavicon,
+    kManifest,
+    kTouchIcon,
+    kLargeIconCache,
+    kRemovedPlate,
+    kProductMark,
+    kSourceCount
+  };
+
+  struct Artwork {
+    cc::PaintImage image;
+    int quality = 0;
+    std::optional<SkColor> monochrome_ink;
+  };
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
+    monogram_ = MonogramForSite(page_url);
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
+    std::vector<Candidate> svg_icons;
+    for (const auto& icon : web_contents()->GetFaviconURLs()) {
+      using blink::mojom::FaviconIconType;
+      switch (icon->icon_type) {
+        case FaviconIconType::kTouchIcon:
+        case FaviconIconType::kTouchPrecomposedIcon:
+          touch_icons.push_back(MakeCandidate(icon->icon_url, icon->icon_sizes));
+          break;
+        case FaviconIconType::kFavicon:
+          if (base::EndsWith(icon->icon_url.path(), ".svg",
+                             base::CompareCase::INSENSITIVE_ASCII) ||
+              icon->icon_url.spec().starts_with("data:image/svg+xml")) {
+            svg_icons.push_back(MakeCandidate(icon->icon_url, icon->icon_sizes));
+          } else {
+            favicons.push_back(MakeCandidate(icon->icon_url, icon->icon_sizes));
+          }
+          break;
+        default:
+          break;
+      }
+    }
+
+    RequestCandidates(kSvg, std::move(svg_icons));
+    RequestCandidates(kFavicon, std::move(favicons));
+    RequestCandidates(kTouchIcon, std::move(touch_icons));
+    RequestIcon(kProductMark, WorkspaceProductMark(page_url));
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
+      if (std::ranges::contains(
+              icon.purpose, blink::mojom::ManifestImageResource::Purpose::ANY)) {
+        candidates.push_back(MakeCandidate(icon.src, icon.sizes));
+      }
+    }
+    RequestCandidates(kManifest, std::move(candidates));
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
+    auto logo = browseros::PrepareSiteLogo(bitmap);
+    if (quality < kMinSiteIconPixels || logo.bitmap.drawsNothing()) {
+      return;
+    }
+
+    auto& artwork = images_[logo.native_alpha || source == kProductMark ? source
+                                                         : kRemovedPlate];
+    if (quality <= artwork.quality) {
+      return;
+    }
+    artwork = {
+        cc::PaintImageBuilder::WithDefault()
+            .set_id(cc::PaintImage::GetNextId())
+            .set_image(logo.bitmap.asImage(), cc::PaintImage::GetNextContentId())
+            .TakePaintImage(),
+        quality,
+        logo.monochrome_ink};
+    host_->SchedulePaint();
+  }
+
+  const raw_ref<TabIcon> host_;
+  std::array<Artwork, kSourceCount> images_;
+  std::array<base::flat_set<GURL>, kSourceCount> requested_;
+  GURL requested_manifest_;
+  bool requested_cache_ = false;
+  std::u16string monogram_ = u"R";
+  base::CancelableTaskTracker cache_task_;
+  base::WeakPtrFactory<PinnedTileIcon> callbacks_{this};
+};
+
 class TabIcon::CrashAnimation : public gfx::LinearAnimation,
@@ -156,2 +506,16 @@ TabIcon::~TabIcon() = default;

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
@@ -161,3 +525,11 @@ void TabIcon::SetData(const tabs::TabData& data) {
   is_monochrome_favicon_ = data.is_monochrome_favicon;
+  const std::u16string monogram = data.last_committed_url.SchemeIsHTTPOrHTTPS()
+                                    ? MonogramForSite(data.last_committed_url)
+                                    : std::u16string();
+  const bool site_changed = site_monogram_ != monogram;
+  site_monogram_ = monogram;
   SetIcon(data.favicon, data.should_themify_favicon);
+  if (site_changed) {
+    UpdateThemedFavicon();
+  }
   SetNetworkState(data.network_state);
@@ -268,2 +640,12 @@ void TabIcon::OnDiscardRingTreatmentEnabledChanged() {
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
@@ -715,2 +1097,25 @@ void TabIcon::UpdateThrobber() {

+void TabIcon::SetFaviconColors(SkColor foreground, SkColor background) {
+  if (favicon_foreground_ == foreground && favicon_background_ == background) {
+    return;
+  }
+  favicon_foreground_ = foreground;
+  favicon_background_ = background;
+  UpdateThemedFavicon();
+}
+
+SkColor TabIcon::GetFaviconForeground() const {
+  return favicon_foreground_ != SK_ColorTRANSPARENT
+             ? favicon_foreground_
+             : GetColorProvider()->GetColor(ui::kColorSysOnSurfaceVariant);
+}
+
+SkColor TabIcon::GetFaviconBackground() const {
+  return favicon_background_ != SK_ColorTRANSPARENT
+             ? favicon_background_
+             : GetColorProvider()->GetColor(
+                   is_active_tab_ ? kColorTabBackgroundActiveFrameActive
+                                  : kColorTabBackgroundInactiveFrameActive);
+}
+
 void TabIcon::UpdateThemedFavicon() {
@@ -720,3 +1125,12 @@ void TabIcon::UpdateThemedFavicon() {

-  if (!GetNonDefaultFavicon() || should_themify_favicon_) {
+  if (!site_monogram_.empty() && GetNonDefaultFavicon() &&
+      !should_themify_favicon_ && favicon_.IsImage()) {
+    const auto ink = GetFaviconForeground();
+    themed_favicon_ = browseros::CleanFavicon(
+        favicon_.Rasterize(GetColorProvider()), ink, GetFaviconBackground());
+    if (themed_favicon_.isNull()) {
+      themed_favicon_ =
+          browseros::SiteMonogram(site_monogram_, ink, gfx::kFaviconSize);
+    }
+  } else if (!GetNonDefaultFavicon() || should_themify_favicon_) {
     themed_favicon_ = tabs::ThemeFaviconForTab(
