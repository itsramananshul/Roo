diff --git a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.cc b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.cc
index b7cdb8f55758ada28f37ffe6b78cfe1725fbc291..6d01ed93bebbefa8cd9ea69e09abccb1b887e04d 100644
--- a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.cc
+++ b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.cc
@@ -11,13 +11,18 @@
 #include "base/functional/bind.h"
 #include "base/i18n/number_formatting.h"
 #include "base/i18n/rtl.h"
+#include "components/vector_icons/vector_icons.h"
 #include "base/metrics/histogram_functions.h"
 #include "base/metrics/user_metrics.h"
 #include "base/metrics/user_metrics_action.h"
 #include "base/time/time.h"
 #include "chrome/browser/ui/actions/chrome_action_id.h"
 #include "chrome/browser/ui/animation/browser_animation_controller.h"
+#include "chrome/browser/profiles/profile.h"
 #include "chrome/browser/ui/animation/browser_animation_types.h"
+#include "chrome/grit/theme_resources.h"
+#include "ui/base/models/image_model.h"
+#include "ui/views/layout/box_layout.h"
 #include "chrome/browser/ui/browser_actions.h"
 #include "chrome/browser/ui/browser_element_identifiers.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_features.h"
@@ -64,6 +69,7 @@
 #include "ui/display/screen.h"
 #include "ui/events/event.h"
 #include "ui/gfx/geometry/point.h"
+#include "ui/views/accessibility/view_accessibility.h"
 #include "ui/views/background.h"
 #include "ui/views/controls/button/label_button.h"
 #include "ui/views/controls/focus_ring.h"
@@ -141,6 +147,48 @@ VerticalTabStripRegionView::VerticalTabStripRegionView(
   top_button_separator_->SetProperty(
       views::kMarginsKey, gfx::Insets::VH(0, region_horizontal_padding));

+  // Keep the tab-strip buttons above this row so tab search, collapsed
+  // groups, and the platform caption controls retain their existing paths.
+  auto* profile_row = AddChildView(std::make_unique<views::View>());
+  profile_row->SetProperty(
+      views::kMarginsKey, gfx::Insets::VH(4, region_horizontal_padding));
+  auto* profile_layout = profile_row->SetLayoutManager(
+      std::make_unique<views::BoxLayout>(
+          views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 4));
+  profile_layout->set_cross_axis_alignment(
+      views::BoxLayout::CrossAxisAlignment::kCenter);
+
+  auto open_profile_menu = base::BindRepeating(
+      &BrowserView::ShowAvatarBubbleFromAvatarButton,
+      base::Unretained(browser_view), /*is_source_accelerator=*/false);
+  auto* panda = profile_row->AddChildView(
+      std::make_unique<views::LabelButton>(open_profile_menu));
+  panda->SetImageModel(
+      views::Button::STATE_NORMAL,
+      ui::ImageModel::FromResourceId(IDR_ROO_ASSISTANT_ICON));
+  panda->SetTooltipText(u"Roo profiles");
+  panda->GetViewAccessibility().SetName(u"Roo profiles");
+
+  auto* space = profile_row->AddChildView(std::make_unique<views::View>());
+  profile_layout->SetFlexForView(space, 1);
+  auto* profile_button = profile_row->AddChildView(
+      std::make_unique<views::LabelButton>(std::move(open_profile_menu)));
+  profile_button->SetImageModel(
+      views::Button::STATE_NORMAL,
+      ui::ImageModel::FromVectorIcon(vector_icons::kExpandMoreOldIcon,
+                                    kColorToolbarButtonIcon, 14));
+  profile_button->SetTooltipText(u"Switch profile");
+  profile_button->GetViewAccessibility().SetName(u"Switch profile");
+  profile_row->SetVisible(browser_view->GetProfile()->IsRegularProfile());
+  profile_button->SetVisible(!state_controller_->IsCollapsed());
+  profile_collapse_subscription_ =
+      state_controller_->RegisterOnCollapseChanged(base::BindRepeating(
+          [](views::View* button, tabs::VerticalTabStripCollapseState state) {
+            button->SetVisible(
+                state == tabs::VerticalTabStripCollapseState::kExpanded);
+          },
+          base::Unretained(profile_button)));
+
   bottom_button_container_ =
       AddChildView(std::make_unique<VerticalTabStripBottomContainer>(
           state_controller_, root_action_item, browser_view->browser(),
