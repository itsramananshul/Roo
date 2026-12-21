diff --git a/third_party/blink/renderer/core/exported/web_view_test.cc b/third_party/blink/renderer/core/exported/web_view_test.cc
index e2a4405365354d40c9b2107d0e2d7b87f921fd1c..8de66477a554d0010784b02d2462d9a5faba1f00 100644
--- a/third_party/blink/renderer/core/exported/web_view_test.cc
+++ b/third_party/blink/renderer/core/exported/web_view_test.cc
@@ -147,6 +147,7 @@
 #include "third_party/blink/renderer/core/paint/paint_layer_painter.h"
 #include "third_party/blink/renderer/core/paint/paint_layer_scrollable_area.h"
 #include "third_party/blink/renderer/core/scroll/scroll_types.h"
+#include "third_party/blink/renderer/core/scroll/scrollbar_theme.h"
 #include "third_party/blink/renderer/core/testing/color_scheme_helper.h"
 #include "third_party/blink/renderer/core/testing/fake_web_plugin.h"
 #include "third_party/blink/renderer/core/testing/mock_clipboard_host.h"
@@ -7090,6 +7091,46 @@ TEST_F(OverlayScrollbarWebViewTest,
   ASSERT_NE(nullptr, layout_viewport->VerticalScrollbar());
   EXPECT_TRUE(layout_viewport->VerticalScrollbar()->IsOverlayScrollbar());
 }
+
+TEST_F(OverlayScrollbarWebViewTest, ThinOverlayIsLocalToThePageAndReversible) {
+  WebViewImpl* web_view = web_view_helper_.Initialize();
+  web_view->MainFrameViewWidget()->Resize(gfx::Size(800, 600));
+  frame_test_helpers::LoadHTMLString(
+      web_view->MainFrameImpl(),
+      "<style>body { margin: 0; height: 3000px; }</style>",
+      url_test_helpers::ToKURL("https://example.test/"));
+  UpdateAllLifecyclePhases();
+
+  auto* viewport = web_view->MainFrameImpl()->GetFrameView()->LayoutViewport();
+  ASSERT_NE(nullptr, viewport->VerticalScrollbar());
+  ASSERT_FALSE(viewport->VerticalScrollbar()->IsOverlayScrollbar());
+
+  auto prefs = web_view->GetWebPreferences();
+  prefs.prefer_thin_overlay_scrollbars = true;
+  web_view->SetWebPreferences(prefs);
+  UpdateAllLifecyclePhases();
+
+  const auto* scrollbar = viewport->VerticalScrollbar();
+  ASSERT_NE(nullptr, scrollbar);
+  EXPECT_TRUE(scrollbar->IsOverlayScrollbar());
+  EXPECT_FALSE(scrollbar->GetTheme().NativeThemeHasButtons());
+  EXPECT_FALSE(ScrollbarTheme::OverlayScrollbarsEnabled());
+
+  prefs.in_forced_colors = true;
+  web_view->SetWebPreferences(prefs);
+  UpdateAllLifecyclePhases();
+
+  ASSERT_NE(nullptr, viewport->VerticalScrollbar());
+  EXPECT_FALSE(viewport->VerticalScrollbar()->IsOverlayScrollbar());
+
+  prefs.in_forced_colors = false;
+  prefs.prefer_thin_overlay_scrollbars = false;
+  web_view->SetWebPreferences(prefs);
+  UpdateAllLifecyclePhases();
+
+  ASSERT_NE(nullptr, viewport->VerticalScrollbar());
+  EXPECT_FALSE(viewport->VerticalScrollbar()->IsOverlayScrollbar());
+}
 #endif  // (BUILDFLAG(IS_CHROMEOS) || BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_WIN))

 TEST_F(WebViewTest, DeviceEmulationResetScrollbars) {
