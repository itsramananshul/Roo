diff --git a/content/browser/devtools/protocol/devtools_download_manager_delegate.cc b/content/browser/devtools/protocol/devtools_download_manager_delegate.cc
index ade00505f286006ccd63e618539339fbfca1033f..375a6c7fca07facc11713bd6a9c2286621b6c182 100644
--- a/content/browser/devtools/protocol/devtools_download_manager_delegate.cc
+++ b/content/browser/devtools/protocol/devtools_download_manager_delegate.cc
@@ -143,6 +143,23 @@ bool DevToolsDownloadManagerDelegate::ShouldOpenDownload(
   return true;
 }

+// Even enabling download events with default behavior installs this proxy
+// for the lifetime of the browser context. Keep user actions on existing
+// downloads with the browser, independent of the target for new downloads.
+void DevToolsDownloadManagerDelegate::OpenDownload(
+    download::DownloadItem* item) {
+  if (original_download_delegate_) {
+    original_download_delegate_->OpenDownload(item);
+  }
+}
+
+void DevToolsDownloadManagerDelegate::ShowDownloadInShell(
+    download::DownloadItem* item) {
+  if (original_download_delegate_) {
+    original_download_delegate_->ShowDownloadInShell(item);
+  }
+}
+
 void DevToolsDownloadManagerDelegate::GetNextId(
     content::DownloadIdCallback callback) {
   static uint32_t next_id = download::DownloadItem::kInvalidId + 1;
