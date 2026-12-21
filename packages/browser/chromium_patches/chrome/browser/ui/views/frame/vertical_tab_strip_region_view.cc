diff --git a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.cc b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.cc
index b7cdb8f55758ada28f37ffe6b78cfe1725fbc291..6ff8dfc0909dbea36c0a7a06e8fbdece5cce5ce3 100644
--- a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.cc
+++ b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.cc
@@ -11,18 +11,29 @@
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
+#include "ui/base/resource/resource_bundle.h"
+#include "ui/gfx/image/image_skia_operations.h"
+#include "ui/views/layout/box_layout.h"
 #include "chrome/browser/ui/browser_actions.h"
+#include "chrome/browser/ui/views/tabs/shared/new_tab_button.h"
+#include "components/prefs/pref_service.h"
 #include "chrome/browser/ui/browser_element_identifiers.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_features.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
 #include "chrome/browser/ui/color/chrome_color_id.h"
+#include "chrome/browser/roo/core/roo_appearance_metrics.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/ui/layout_constants.h"
 #include "chrome/browser/ui/omnibox/omnibox_tab_helper.h"
 #include "chrome/browser/ui/tabs/features.h"
@@ -64,7 +75,9 @@
 #include "ui/display/screen.h"
 #include "ui/events/event.h"
 #include "ui/gfx/geometry/point.h"
+#include "ui/views/accessibility/view_accessibility.h"
 #include "ui/views/background.h"
+#include "ui/views/controls/button/image_button.h"
 #include "ui/views/controls/button/label_button.h"
 #include "ui/views/controls/focus_ring.h"
 #include "ui/views/controls/resize_area.h"
@@ -141,6 +154,62 @@ VerticalTabStripRegionView::VerticalTabStripRegionView(
   top_button_separator_->SetProperty(
       views::kMarginsKey, gfx::Insets::VH(0, region_horizontal_padding));

+  // Keep the tab-strip buttons above this row so tab search, collapsed
+  // groups, and the platform caption controls retain their existing paths.
+  auto* profile_row = AddChildView(std::make_unique<views::View>());
+  roo_profile_row_ = profile_row;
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
+      std::make_unique<views::ImageButton>(open_profile_menu));
+  panda->SetImageHorizontalAlignment(views::ImageButton::ALIGN_CENTER);
+  panda->SetImageVerticalAlignment(views::ImageButton::ALIGN_MIDDLE);
+  panda->SetImageModel(
+      views::Button::STATE_NORMAL,
+      ui::ImageModel::FromImageSkia(gfx::ImageSkiaOperations::CreateResizedImage(
+          *ui::ResourceBundle::GetSharedInstance().GetImageSkiaNamed(
+              IDR_ROO_ASSISTANT_ICON),
+          skia::ImageOperations::RESIZE_BEST,
+          gfx::Size(browseros::appearance::kPandaSize,
+                    browseros::appearance::kPandaSize))));
+  panda->SetPreferredSize(gfx::Size(browseros::appearance::kPandaSize,
+                                    browseros::appearance::kProfileRowHeight));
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
+  profile_button->SetPreferredSize(gfx::Size(
+      browseros::appearance::kProfileButtonWidth,
+      browseros::appearance::kProfileButtonHeight));
+  profile_button->SetProperty(views::kElementIdentifierKey, kRooProfileMenuAnchor);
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
@@ -195,6 +264,14 @@ VerticalTabStripRegionView::VerticalTabStripRegionView(
   }

   SetNotifyEnterExitOnChild(true);
+  auto* prefs = browser_view->GetProfile()->GetPrefs();
+  if (prefs->FindPreference(browseros::prefs::kAppearanceLook)) {
+    roo_rail_prefs_.Init(prefs);
+    roo_rail_prefs_.Add(
+        browseros::prefs::kAppearanceLook,
+        base::BindRepeating(&VerticalTabStripRegionView::UpdateRooRail,
+                            base::Unretained(this)));
+  }
   UpdateColors();
 }

@@ -312,12 +389,19 @@ bool VerticalTabStripRegionView::IsPositionInWindowCaption(
   return true;
 }

+DEFINE_CLASS_ELEMENT_IDENTIFIER_VALUE(VerticalTabStripRegionView,
+                                      kRooProfileMenuAnchor);
+
 void VerticalTabStripRegionView::SetToolbarHeightForLayout(int toolbar_height) {
   top_button_container_->SetToolbarHeightForLayout(toolbar_height);
 }

 void VerticalTabStripRegionView::SetCaptionButtonWidthForLayout(
     int caption_button_width) {
+  if (roo_caption_width_ != caption_button_width) {
+    roo_caption_width_ = caption_button_width;
+    UpdateRooRail();
+  }
   top_button_container_->SetCaptionButtonWidthForLayout(caption_button_width);
 }

@@ -346,6 +430,12 @@ void VerticalTabStripRegionView::SetTransitionButtonOpacity(float opacity) {
   }
 }

+int VerticalTabStripRegionView::GetDefaultUncollapsedWidth() const {
+  return browseros::UsesNewLook(browser_view()->GetProfile()->GetPrefs())
+             ? browseros::appearance::kRailWidth
+             : tabs::kVerticalTabStripDefaultUncollapsedWidth;
+}
+
 bool VerticalTabStripRegionView::WillWrapDueToOverflow(
     int available_width) const {
   return top_button_container_->WillWrapDueToOverflow(available_width);
@@ -605,11 +695,9 @@ void VerticalTabStripRegionView::OnResize(int resize_amount,
   if (!new_state.collapsed) {
     new_state.uncollapsed_width =
         std::clamp(proposed_width, kUncollapsedMinWidth, kUncollapsedMaxWidth);
-    if (std::abs(new_state.uncollapsed_width -
-                 tabs::kVerticalTabStripDefaultUncollapsedWidth) <
-        kSnapDistance) {
-      new_state.uncollapsed_width =
-          tabs::kVerticalTabStripDefaultUncollapsedWidth;
+    const int default_width = GetDefaultUncollapsedWidth();
+    if (std::abs(new_state.uncollapsed_width - default_width) < kSnapDistance) {
+      new_state.uncollapsed_width = default_width;
     }
     if (done_resizing) {
       // We only want to save the uncollapsed width to the state controller if
@@ -743,11 +831,14 @@ void VerticalTabStripRegionView::OnTabStripViewSet() {
   std::optional<size_t> separator_index = GetIndexOf(top_button_separator_);
   CHECK(separator_index.has_value());
   ReorderChildView(tab_strip_view(), separator_index.value() + 1);
+  UpdateRooRail();

   OnCollapseStateChanged(state_controller_->GetCollapseState());
 }

 void VerticalTabStripRegionView::OnTabStripViewWillClear() {
+  new_tab_row_pressed_subscription_ = {};
+  bottom_button_container_->SetVisible(true);
   on_animation_update_subscription_.reset();
   expand_on_hover_enabled_changed_subscription_.reset();
   omnibox_tab_helper_observation_.Reset();
@@ -770,6 +861,7 @@ void VerticalTabStripRegionView::OnCollapseStateChanged(

   if (tab_strip_view()) {
     tab_strip_view()->SetCollapsedState(collapsed);
+    UpdateRooRail();
   }

   if ((state == tabs::VerticalTabStripCollapseState::kCollapsing) ||
@@ -804,6 +896,89 @@ void VerticalTabStripRegionView::UpdateColors() {
                                         : kColorTabDividerFrameInactive);
 }

+void VerticalTabStripRegionView::UpdateRooRail() {
+  if (!tab_strip_view() || !tab_strip_view()->GetUnpinnedTabsContainer()) {
+    return;
+  }
+
+  auto* tabs = tab_strip_view()->GetUnpinnedTabsContainer();
+  const bool new_rail =
+      state_controller_->GetCollapseState() ==
+          tabs::VerticalTabStripCollapseState::kExpanded &&
+      browseros::UsesNewLook(browser_view()->GetProfile()->GetPrefs());
+  const int hpad = new_rail ? browseros::appearance::kRailHorizontalPadding
+                          : GetLayoutConstant(LayoutConstant::kVerticalTabStripHorizontalPadding);
+  roo_profile_row_->SetProperty(
+      views::kMarginsKey,
+      new_rail ? gfx::Insets::TLBR(
+                     browseros::appearance::kRailTopPadding +
+                         (roo_caption_width_ > 0
+                              ? browseros::appearance::kToolbarHeight
+                              : 0),
+                     hpad, browseros::appearance::kProfileRowBottomMargin, hpad)
+               : gfx::Insets::VH(4, hpad));
+
+  // Tab search and saved groups are available from the app menu. The
+  // toolbar sidebar button controls the collapsed state.
+  const bool new_look =
+      browseros::UsesNewLook(browser_view()->GetProfile()->GetPrefs());
+  top_button_container_->SetVisible(!new_look);
+  top_button_separator_->SetVisible(!new_look);
+  if (new_look) {
+    ReorderChildView(roo_profile_row_, 0);
+    ReorderChildView(tab_strip_view(), 1);
+    ReorderChildView(top_button_container_, 2);
+    ReorderChildView(top_button_separator_, 3);
+  } else {
+    ReorderChildView(top_button_container_, 0);
+    ReorderChildView(top_button_separator_, 1);
+    ReorderChildView(roo_profile_row_, 2);
+    ReorderChildView(tab_strip_view(), 3);
+  }
+  flex_layout_->SetInteriorMargin(gfx::Insets::TLBR(
+      0, 0,
+      new_rail ? browseros::appearance::kRailBottomPadding
+               : GetLayoutConstant(
+                     LayoutConstant::kVerticalTabStripUncollapsedVerticalPadding),
+      0));
+  tab_strip_view()->SetProperty(
+      views::kMarginsKey,
+      gfx::Insets::VH(new_rail ? 0 : GetLayoutConstant(
+          LayoutConstant::kVerticalTabStripCollapsedVerticalPadding), 0));
+
+  // The footer is retained for Classic and the collapsed rail. The inline
+  // button uses the same NewTabButton, action item, menu and click metrics.
+  if (new_rail && bottom_button_container_->GetVisible()) {
+    auto row = std::make_unique<views::View>();
+    auto* layout = row->SetLayoutManager(std::make_unique<views::BoxLayout>(
+        views::BoxLayout::Orientation::kVertical,
+        gfx::Insets::TLBR(0, 0, browseros::appearance::kNewTabRowBottomMargin, 0),
+        browseros::appearance::kNewTabDividerPadding));
+    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
+    auto* divider = row->AddChildView(std::make_unique<views::Separator>());
+    divider->SetColorId(kColorTabDividerFrameActive);
+    auto* button = row->AddChildView(std::make_unique<shared::NewTabButton>(
+        browser_view()->browser(), browseros::appearance::kTabRowHeight, 15,
+        browseros::appearance::kTabRadius));
+    button->SetShouldShowLabel(true);
+    button->SetLabelText(l10n_util::GetStringUTF16(IDS_TOOLTIP_NEW_TAB));
+    button->SetHorizontalAlignment(gfx::ALIGN_LEFT);
+    button->SetInsets(gfx::Insets::VH(0, 7));
+    button->SetPaintTransparentForGlass(true);
+    new_tab_row_pressed_subscription_ =
+        button->RegisterWillInvokeActionCallback(base::BindRepeating(
+            &VerticalTabStripRegionView::RecordNewTabButtonPressed,
+            base::Unretained(this)));
+    tabs->SetRooNewTabRow(std::move(row));
+    bottom_button_container_->SetVisible(false);
+  } else if (!new_rail && !bottom_button_container_->GetVisible()) {
+    new_tab_row_pressed_subscription_ = {};
+    tabs->SetRooNewTabRow(nullptr);
+    bottom_button_container_->SetVisible(true);
+  }
+  InvalidateLayout();
+}
+
 bool VerticalTabStripRegionView::IsFrameActive() const {
   return GetWidget() ? GetWidget()->ShouldPaintAsActive() : true;
 }
@@ -822,7 +997,9 @@ gfx::Rect VerticalTabStripRegionView::GetTabStripDraggableBounds() const {
   gfx::Rect tab_strip_draggable_bounds = tab_strip_view()->GetBoundsInScreen();
   tab_strip_draggable_bounds.set_height(
       GetBoundsInScreen().bottom() -
-      bottom_button_container_->GetMinimumSize().height() -
+      (bottom_button_container_->GetVisible()
+           ? bottom_button_container_->GetMinimumSize().height()
+           : 0) -
       flex_layout_->interior_margin().height() -
       tab_strip_draggable_bounds.y());
   return tab_strip_draggable_bounds;
