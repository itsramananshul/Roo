diff --git a/components/os_crypt/common/keychain_password_mac.mm b/components/os_crypt/common/keychain_password_mac.mm
index 212b93095214422112afd346e36cd2838891725b..630cb01fd00aecbe35959cadfe06a584fe10a1e8 100644
--- a/components/os_crypt/common/keychain_password_mac.mm
+++ b/components/os_crypt/common/keychain_password_mac.mm
@@ -35,8 +35,8 @@ namespace {
 const char kDefaultServiceName[] = "Chrome Safe Storage";
 const char kDefaultAccountName[] = "Chrome";
 #else
-const char kDefaultServiceName[] = "Chromium Safe Storage";
-const char kDefaultAccountName[] = "Chromium";
+const char kDefaultServiceName[] = "Roo Browser Safe Storage";
+const char kDefaultAccountName[] = "Roo Browser";
 #endif
 
 // These values are persisted to logs. Entries should not be renumbered and
