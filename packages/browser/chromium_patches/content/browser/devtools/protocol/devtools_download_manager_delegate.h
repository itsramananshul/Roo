diff --git a/content/browser/devtools/protocol/devtools_download_manager_delegate.h b/content/browser/devtools/protocol/devtools_download_manager_delegate.h
index db74ba86f034345d2c7f108ec7fa389a1a93be2a..6a380c546fc1235280dfd405eb5b42671aaa17cb 100644
--- a/content/browser/devtools/protocol/devtools_download_manager_delegate.h
+++ b/content/browser/devtools/protocol/devtools_download_manager_delegate.h
@@ -80,6 +80,8 @@ class CONTENT_EXPORT DevToolsDownloadManagerDelegate
   bool ShouldOpenDownload(
       download::DownloadItem* item,
       content::DownloadOpenDelayedCallback callback) override;
+  void OpenDownload(download::DownloadItem* item) override;
+  void ShowDownloadInShell(download::DownloadItem* item) override;
   void GetNextId(content::DownloadIdCallback callback) override;
   download::DownloadItem* GetDownloadByGuid(const std::string& guid) override;
   bool SupportsHistoryLoading() override;
