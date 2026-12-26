diff --git a/chrome/browser/extensions/api/roo/roo_api.cc b/chrome/browser/extensions/api/roo/roo_api.cc
new file mode 100644
index 0000000000000000000000000000000000000000..2971f665f88bf145b358e5788450ffbdc496cc37
--- /dev/null
+++ b/chrome/browser/extensions/api/roo/roo_api.cc
@@ -0,0 +1,411 @@
+// Copyright 2024 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/extensions/api/roo/roo_api.h"
+
+#include <algorithm>
+#include <memory>
+#include <optional>
+#include <string>
+#include <utility>
+
+#include "base/files/file_util.h"
+#include "base/logging.h"
+#include "base/strings/utf_string_conversions.h"
+#include "base/time/time.h"
+#include "base/values.h"
+#include "base/version_info/version_info.h"
+#include "build/build_config.h"
+#include "chrome/browser/browser_process.h"
+#include "chrome/browser/infobars/confirm_infobar_creator.h"
+#include "chrome/browser/platform_util.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/themes/theme_service.h"
+#include "chrome/browser/themes/theme_service_factory.h"
+#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
+#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
+#include "chrome/browser/ui/select_file_policy/chrome_select_file_policy.h"
+#include "chrome/browser/ui/tabs/tab_strip_model.h"
+#include "chrome/browser/ui/toasts/api/toast_id.h"
+#include "chrome/browser/ui/toasts/toast_controller.h"
+#include "chrome/common/extensions/api/roo.h"
+#include "chrome/common/pref_names.h"
+#include "components/infobars/content/content_infobar_manager.h"
+#include "components/infobars/core/infobar.h"
+#include "components/infobars/core/infobar_delegate.h"
+#include "components/infobars/core/simple_alert_infobar_delegate.h"
+
+#if BUILDFLAG(IS_MAC)
+#include "chrome/browser/extensions/api/roo/roo_attention_mac.h"
+#endif
+#include "components/prefs/pref_service.h"
+#include "content/public/browser/web_contents.h"
+#include "ui/shell_dialogs/selected_file_info.h"
+
+namespace extensions {
+namespace api {
+
+namespace {
+
+// The browser's own Mode (Settings > Appearance), so that choosing a mode in
+// Roo can switch the tabs, toolbar and chrome:// pages too. It is the only
+// preference outside roo.* that the extension may use.
+bool IsBrowserMode(const std::string& pref_name) {
+  return pref_name == ::prefs::kBrowserColorScheme;
+}
+
+bool IsExposedPref(const std::string& pref_name) {
+  return pref_name.starts_with("roo.") || IsBrowserMode(pref_name);
+}
+
+PrefService* FindPrefService(const std::string& pref_name, Profile* profile) {
+  PrefService* local_state = g_browser_process->local_state();
+  if (local_state && local_state->FindPreference(pref_name)) {
+    return local_state;
+  }
+
+  PrefService* profile_prefs = profile->GetPrefs();
+  if (profile_prefs && profile_prefs->FindPreference(pref_name)) {
+    return profile_prefs;
+  }
+
+  return nullptr;
+}
+
+std::string GetPrefTypeName(const base::Value* value) {
+  switch (value->type()) {
+    case base::Value::Type::BOOLEAN:
+      return "boolean";
+    case base::Value::Type::INTEGER:
+    case base::Value::Type::DOUBLE:
+      return "number";
+    case base::Value::Type::STRING:
+      return "string";
+    case base::Value::Type::LIST:
+      return "list";
+    case base::Value::Type::DICT:
+      return "dictionary";
+    default:
+      return "unknown";
+  }
+}
+
+}  // namespace
+
+ExtensionFunction::ResponseAction RooGetPrefFunction::Run() {
+  std::optional<roo::GetPref::Params> params =
+      roo::GetPref::Params::Create(args());
+  EXTENSION_FUNCTION_VALIDATE(params);
+
+  // Only roo.* preferences and the browser's Mode are exposed.
+  if (!IsExposedPref(params->name)) {
+    return RespondNow(Error("Only roo.* preferences can be read"));
+  }
+
+  Profile* profile = Profile::FromBrowserContext(browser_context());
+  PrefService* prefs = FindPrefService(params->name, profile);
+
+  if (!prefs) {
+    return RespondNow(Error("Preference not found: " + params->name));
+  }
+
+  roo::PrefObject pref_obj;
+  pref_obj.key = params->name;
+
+  // The effective value, so values forced by policy or the command line
+  // (e.g. --disable-browseros-features) show through.
+  const base::Value* value = prefs->FindPreference(params->name)->GetValue();
+
+  pref_obj.type = GetPrefTypeName(value);
+  pref_obj.value = value->Clone();
+
+  return RespondNow(
+      ArgumentList(roo::GetPref::Results::Create(pref_obj)));
+}
+
+ExtensionFunction::ResponseAction RooSetPrefFunction::Run() {
+  std::optional<roo::SetPref::Params> params =
+      roo::SetPref::Params::Create(args());
+  EXTENSION_FUNCTION_VALIDATE(params);
+
+  // Security: only allow modifying roo.* prefs and the browser's Mode.
+  if (!IsExposedPref(params->name)) {
+    return RespondNow(Error("Only roo.* preferences can be modified"));
+  }
+
+  Profile* profile = Profile::FromBrowserContext(browser_context());
+  PrefService* prefs = FindPrefService(params->name, profile);
+
+  if (!prefs) {
+    return RespondNow(Error("Preference not found: " + params->name));
+  }
+
+  const PrefService::Preference* pref = prefs->FindPreference(params->name);
+  if (!pref) {
+    return RespondNow(Error("Preference not found: " + params->name));
+  }
+  if (!pref->IsUserModifiable()) {
+    return RespondNow(Error("Preference is not modifiable: " + params->name));
+  }
+  // PrefService::Set() with a value of the wrong type is a NOTREACHED().
+  if (pref->GetType() != params->value.type()) {
+    return RespondNow(Error("Wrong value type for preference: " +
+                            params->name));
+  }
+
+  if (IsBrowserMode(params->name)) {
+    const int mode = params->value.GetInt();
+    if (mode < 0 ||
+        mode > static_cast<int>(ThemeService::BrowserColorScheme::kMaxValue)) {
+      return RespondNow(Error("Unknown browser mode"));
+    }
+    // The same call chrome://settings/appearance makes.
+    ThemeServiceFactory::GetForProfile(profile)->SetBrowserColorScheme(
+        static_cast<ThemeService::BrowserColorScheme>(mode));
+  } else {
+    prefs->Set(params->name, params->value);
+  }
+
+  return RespondNow(ArgumentList(roo::SetPref::Results::Create(true)));
+}
+
+ExtensionFunction::ResponseAction RooLogMetricFunction::Run() {
+  std::optional<roo::LogMetric::Params> params =
+      roo::LogMetric::Params::Create(args());
+  EXTENSION_FUNCTION_VALIDATE(params);
+  // Roo sends no usage metrics. The function stays so the API is unchanged.
+  return RespondNow(NoArguments());
+}
+
+ExtensionFunction::ResponseAction RooGetVersionNumberFunction::Run() {
+  std::string version = std::string(version_info::GetVersionNumber());
+
+  return RespondNow(
+      ArgumentList(roo::GetVersionNumber::Results::Create(version)));
+}
+
+ExtensionFunction::ResponseAction
+RooGetRooVersionNumberFunction::Run() {
+  std::string version = std::string(version_info::GetBrowserOSVersionNumber());
+
+  return RespondNow(ArgumentList(
+      roo::GetRooVersionNumber::Results::Create(version)));
+}
+
+namespace {
+
+constexpr char kCouldNotShowSelectFileDialogError[] =
+    "Could not show file dialog";
+
+ui::SelectFileDialog::Type GetDialogType(
+    const std::optional<roo::SelectionType>& type) {
+  if (type.has_value() && *type == roo::SelectionType::kFolder) {
+    return ui::SelectFileDialog::SELECT_FOLDER;
+  }
+  return ui::SelectFileDialog::SELECT_OPEN_FILE;
+}
+
+}  // namespace
+
+RooChoosePathFunction::RooChoosePathFunction() = default;
+
+RooChoosePathFunction::~RooChoosePathFunction() {
+  // Clean up pending file dialogs to prevent callbacks to a destroyed object.
+  if (select_file_dialog_.get()) {
+    select_file_dialog_->ListenerDestroyed();
+  }
+}
+
+ExtensionFunction::ResponseAction RooChoosePathFunction::Run() {
+  std::optional<roo::ChoosePath::Params> params =
+      roo::ChoosePath::Params::Create(args());
+  EXTENSION_FUNCTION_VALIDATE(params);
+
+  content::WebContents* web_contents = GetSenderWebContents();
+  if (!web_contents) {
+    return RespondNow(Error(kCouldNotShowSelectFileDialogError));
+  }
+
+  ui::SelectFileDialog::Type dialog_type =
+      ui::SelectFileDialog::SELECT_OPEN_FILE;
+  std::u16string title;
+  base::FilePath starting_path;
+
+  if (params->options) {
+    dialog_type = GetDialogType(params->options->type);
+
+    if (params->options->title) {
+      title = base::UTF8ToUTF16(*params->options->title);
+    }
+
+    if (params->options->starting_directory) {
+      starting_path =
+          base::FilePath::FromUTF8Unsafe(*params->options->starting_directory);
+      // Validate path exists; if not, use empty path (OS default)
+      if (!base::DirectoryExists(starting_path)) {
+        starting_path = base::FilePath();
+      }
+    }
+  }
+
+  gfx::NativeWindow owning_window =
+      platform_util::GetTopLevel(web_contents->GetNativeView());
+
+  select_file_dialog_ = ui::SelectFileDialog::Create(
+      this, std::make_unique<ChromeSelectFilePolicy>(web_contents));
+
+  select_file_dialog_->SelectFile(
+      dialog_type, title, starting_path,
+      nullptr,                       // file_types
+      0,                             // file_type_index
+      base::FilePath::StringType(),  // default_extension
+      owning_window);
+
+  // prevent destruction while dialog is showing
+  AddRef();
+  return RespondLater();
+}
+
+void RooChoosePathFunction::FileSelected(const ui::SelectedFileInfo& file,
+                                               int index) {
+  roo::SelectedPath result;
+  result.path = file.path().AsUTF8Unsafe();
+  result.name = file.path().BaseName().AsUTF8Unsafe();
+
+  Respond(ArgumentList(roo::ChoosePath::Results::Create(result)));
+  Release();
+}
+
+void RooChoosePathFunction::FileSelectionCanceled() {
+  // Return null to indicate cancellation (not an error)
+  base::ListValue results;
+  results.Append(base::Value());
+  Respond(ArgumentList(std::move(results)));
+  Release();
+}
+
+ExtensionFunction::ResponseAction RooShowToastFunction::Run() {
+  std::optional<roo::ShowToast::Params> params =
+      roo::ShowToast::Params::Create(args());
+  EXTENSION_FUNCTION_VALIDATE(params);
+
+  if (params->message.empty()) {
+    return RespondNow(Error("Toast message must not be empty"));
+  }
+
+  Profile* profile = Profile::FromBrowserContext(browser_context());
+  ProfileBrowserCollection* browser_collection =
+      ProfileBrowserCollection::GetForProfile(profile);
+  BrowserWindowInterface* browser =
+      browser_collection ? browser_collection->GetLastActiveBrowser() : nullptr;
+  if (!browser) {
+    return RespondNow(Error("No active browser window"));
+  }
+
+  ToastController* toast_controller = ToastController::From(browser);
+  if (!toast_controller) {
+    return RespondNow(Error("Toast controller unavailable"));
+  }
+
+  ToastParams toast_params(ToastId::kRooToast);
+  toast_params.body_string_override = base::UTF8ToUTF16(params->message);
+  if (params->duration_ms) {
+    constexpr int kMinDurationMs = 1000;
+    constexpr int kMaxDurationMs = 30000;
+    toast_params.timeout_override = base::Milliseconds(
+        std::clamp(*params->duration_ms, kMinDurationMs, kMaxDurationMs));
+  }
+
+  const bool shown = toast_controller->MaybeShowToast(std::move(toast_params));
+  return RespondNow(
+      ArgumentList(roo::ShowToast::Results::Create(shown)));
+}
+
+// Bridges chrome.browserOS.showInfoBar to Chrome's tab-scoped alert infobar.
+ExtensionFunction::ResponseAction RooShowInfoBarFunction::Run() {
+  std::optional<roo::ShowInfoBar::Params> params =
+      roo::ShowInfoBar::Params::Create(args());
+  EXTENSION_FUNCTION_VALIDATE(params);
+
+  if (params->message.empty()) {
+    return RespondNow(Error("InfoBar message must not be empty"));
+  }
+
+  Profile* profile = Profile::FromBrowserContext(browser_context());
+  ProfileBrowserCollection* browser_collection =
+      ProfileBrowserCollection::GetForProfile(profile);
+  BrowserWindowInterface* browser =
+      browser_collection ? browser_collection->GetLastActiveBrowser() : nullptr;
+  if (!browser) {
+    return RespondNow(Error("No active browser window"));
+  }
+
+  content::WebContents* contents =
+      browser->GetTabStripModel()->GetActiveWebContents();
+  if (!contents) {
+    return RespondNow(Error("No active tab"));
+  }
+
+  infobars::ContentInfoBarManager* infobar_manager =
+      infobars::ContentInfoBarManager::FromWebContents(contents);
+  if (!infobar_manager) {
+    return RespondNow(Error("InfoBar manager unavailable"));
+  }
+
+  const bool shown =
+      infobar_manager
+          ->AddInfoBar(CreateConfirmInfoBar(
+              std::make_unique<SimpleAlertInfoBarDelegate>(
+                  infobars::InfoBarDelegate::
+                      BROWSEROS_EXTENSION_INFOBAR_DELEGATE,
+                  nullptr, base::UTF8ToUTF16(params->message),
+                  /*auto_expire=*/true, /*should_animate=*/true,
+                  /*closeable=*/true)))
+          != nullptr;
+
+  return RespondNow(
+      ArgumentList(roo::ShowInfoBar::Results::Create(shown)));
+}
+
+// Bridges chrome.browserOS.requestAttention to the macOS dock bounce. Other
+// platforms report false; extensions there can use chrome.windows.update's
+// drawAttention instead.
+ExtensionFunction::ResponseAction RooRequestAttentionFunction::Run() {
+  std::optional<roo::RequestAttention::Params> params =
+      roo::RequestAttention::Params::Create(args());
+  EXTENSION_FUNCTION_VALIDATE(params);
+
+  bool requested = false;
+#if BUILDFLAG(IS_MAC)
+  const bool critical = params->options && params->options->critical &&
+                        *params->options->critical;
+  requested = roo_attention::RequestAttention(critical);
+#endif
+  return RespondNow(ArgumentList(
+      roo::RequestAttention::Results::Create(requested)));
+}
+
+ExtensionFunction::ResponseAction RooCancelAttentionFunction::Run() {
+#if BUILDFLAG(IS_MAC)
+  roo_attention::CancelAttention();
+#endif
+  return RespondNow(NoArguments());
+}
+
+ExtensionFunction::ResponseAction RooSetDockBadgeFunction::Run() {
+  std::optional<roo::SetDockBadge::Params> params =
+      roo::SetDockBadge::Params::Create(args());
+  EXTENSION_FUNCTION_VALIDATE(params);
+
+  bool set = false;
+#if BUILDFLAG(IS_MAC)
+  roo_attention::SetDockBadge(params->text);
+  set = true;
+#endif
+  return RespondNow(
+      ArgumentList(roo::SetDockBadge::Results::Create(set)));
+}
+
+}  // namespace api
+}  // namespace extensions
