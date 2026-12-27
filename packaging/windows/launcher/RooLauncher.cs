// Roo launcher for Windows: the Windows counterpart of the macOS launch.sh.
//
// Starts the Roo browser and its local agent server, and keeps the server alive
// for as long as the browser is open. build-windows.ps1 compiles this file with
// the .NET Framework compiler that ships with Windows (csc.exe /target:winexe),
// so Roo.exe is a GUI-subsystem program: no console window ever appears, and
// the server it starts runs with CREATE_NO_WINDOW. The build fills in the
// @ROO_...@ placeholders.
//
// Written in C# 5 on purpose: that is what the in-box csc.exe accepts.
//
// Layout, relative to Roo.exe:
//   browser\RooNav.exe                 the browser (with its version folder)
//   extension\                         Roo's extension, loaded unpacked
//   server\resources\bin\roo-server.exe, uv.exe
//
// State lives under %LOCALAPPDATA%\Roo (override: ROO_DATA_ROOT):
//   profile\   browser profile (override: ROO_PROFILE_DIR)
//   data\      server state (ROO_DIR)
//   logs\      launcher.log, server.log
//   server.config.json
//   old-logs-cleared   logs of 0.0.200 and earlier still to be cleared, or "all cleared"
//
// Other overrides, as in launch.sh: ROO_SERVER_PORT, ROO_CDP_PORT,
// ROO_TRUSTED_ORIGINS. ROO_NO_DIALOG=1 logs errors instead of showing a dialog,
// and ROO_EXTRA_BROWSER_ARGS is appended to the browser's command line (for
// diagnostics, e.g. --enable-logging).

using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;

[assembly: AssemblyTitle("Roo")]
[assembly: AssemblyDescription("Roo")]
[assembly: AssemblyProduct("Roo")]
[assembly: AssemblyCompany("Roo")]
[assembly: AssemblyCopyright("Copyright 2026 Roo contributors")]
[assembly: AssemblyVersion("@ROO_VERSION_QUAD@")]
[assembly: AssemblyFileVersion("@ROO_VERSION_QUAD@")]
[assembly: AssemblyInformationalVersion("@ROO_VERSION@")]

static class RooLauncher
{
    const string RooVersion = "@ROO_VERSION@";
    const string ChromiumVersion = "@CHROMIUM_VERSION@";
    const string ExtensionId = "@ROO_EXTENSION_ID@";
    const int DefaultServerPort = 9216;
    const int DefaultCdpPort = 9311;

    // Keep these equal to apps/server/src/lib/agents/host-acp/config.ts
    // (build-windows.ps1 checks they are).
    static readonly string[][] AcpAdapters = new string[][] {
        new string[] { "claude-agent-acp", "@agentclientprotocol/claude-agent-acp@^0.115.1" },
        new string[] { "codex-acp", "@agentclientprotocol/codex-acp@2.18.0" },
    };

    static string here, browserExe, serverExe, legacyServerExe, resourcesDir, uvExe;
    static string dataRoot, profileDir, dataDir, executionDir, logDir;
    static readonly object logLock = new object();
    static StreamWriter serverLog;
    static Process server;
    static int serverPort, cdpPort;
    static Mutex instance; // held by the one launcher of a profile

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int MessageBoxW(IntPtr hWnd, string text, string caption, uint type);

    // The link or file Windows asked Roo to open (Roo as the default browser),
    // or null for a plain start.
    static string openTarget;

    // The browser switches Windows started Roo with (its jump list), ready to
    // append to a command line; empty for a plain start.
    static string browserSwitches = "";

    [STAThread]
    static int Main()
    {
        try
        {
            ResolvePaths();
            Directory.CreateDirectory(profileDir);
            Directory.CreateDirectory(executionDir);
            Directory.CreateDirectory(logDir);
            Log("launch " + RooVersion);
            RepairEnvironment();
            browserSwitches = ReadBrowserSwitches();
            openTarget = ReadOpenTarget();

            // Double-clicking Roo while it is already running hands the request
            // to the running browser, which opens a window, instead of starting
            // a second browser and server.
            bool owned;
            instance = new Mutex(true, "Local\\Roo-Launcher-" + ShortHash(profileDir.ToLowerInvariant()), out owned);
            // Another launcher holds the mutex while it starts or stops Roo. Wait
            // for its browser to take the profile, or for it to exit, instead of
            // starting a browser without Roo's server and flags.
            if (!owned && !ProfileInUse()) owned = WaitForLauncherMutex(instance);
            if (ProfileInUse())
            {
                Log("Roo is already running; handing over to it");
                StartProcess(browserExe, Quote("--user-data-dir=" + profileDir) + browserSwitches + OpenTargetArgs(), Path.GetDirectoryName(browserExe), false);
                return 0;
            }
            if (!owned)
            {
                Log("another Roo launcher is still busy after 30 s");
                ShowError("Roo is still starting. Try again in a moment.");
                return 1;
            }
            return Run();
        }
        catch (Exception e)
        {
            Log("fatal: " + e);
            ShowError("Roo could not start: " + e.Message);
            return 1;
        }
        finally
        {
            StopServer();
            if (instance != null) instance.Dispose();
        }
    }

    // Waits up to 30 s for another launcher to release the mutex. Returns false
    // early once that launcher's browser has the profile open.
    static bool WaitForLauncherMutex(Mutex mutex)
    {
        for (int i = 0; i < 120; i++)
        {
            try
            {
                if (mutex.WaitOne(250)) return true;
            }
            catch (AbandonedMutexException)
            {
                // The other launcher exited without releasing it; we own it now.
                return true;
            }
            if (ProfileInUse()) return false;
        }
        return false;
    }

    // Windows starts a default browser as `Roo.exe --single-argument <link>`
    // (the installer registers it that way, like Chrome): the rest of the
    // command line after the switch is one link, spaces included. Only web
    // pages and existing local files are passed on to the browser.
    static string ReadOpenTarget()
    {
        string line = Environment.CommandLine;
        const string marker = " --single-argument ";
        int at = line.IndexOf(marker, StringComparison.Ordinal);
        string target = null;
        if (at >= 0)
        {
            target = line.Substring(at + marker.Length).Trim();
        }
        else
        {
            string[] argv = Environment.GetCommandLineArgs();
            if (argv.Length == 2 || browserSwitches.Length > 0) target = argv[argv.Length - 1];
        }
        if (!AcceptableOpenTarget(target) && !IsRooPageFromJumpList(target)) return null;
        Log("asked to open " + (target.Length > 200 ? target.Substring(0, 200) + "..." : target));
        return target;
    }

    // The jump list (right-click on Roo's taskbar icon) starts Roo.exe with the
    // browser's own switches: `--user-data-dir=... --profile-directory=...
    // --incognito`, or a page with `--win-jumplist-action=...`. Only these are
    // passed on; the data folder is always this launcher's. A link that another
    // program opens comes after --single-argument and can never add a switch.
    static string ReadBrowserSwitches()
    {
        if (Environment.CommandLine.IndexOf(" --single-argument ", StringComparison.Ordinal) >= 0) return "";
        var switches = new StringBuilder();
        foreach (string arg in Environment.GetCommandLineArgs())
        {
            if (arg == "--incognito" ||
                Regex.IsMatch(arg, "^--profile-directory=[A-Za-z0-9][A-Za-z0-9 _-]*$") ||
                Regex.IsMatch(arg, "^--win-jumplist-action=[a-z-]+$"))
                switches.Append(' ').Append(Quote(arg));
        }
        return switches.ToString();
    }

    // The jump list's Recently closed pages can be Roo's own: a page of the app,
    // or a saved chat. Nothing else may follow, because the app acts on some
    // addresses by itself (`?q=` sends the agent a message).
    static bool IsRooPageFromJumpList(string target)
    {
        return browserSwitches.Contains("--win-jumplist-action=") &&
            Regex.IsMatch(target, "^chrome-extension://" + ExtensionId + "/app\\.html" +
                "(#/[a-z/-]*(\\?conversationId=[A-Za-z0-9_-]+)?)?\\z");
    }

    static bool AcceptableOpenTarget(string target)
    {
        if (string.IsNullOrEmpty(target) || target.Length > 8192) return false;
        if (target.IndexOfAny(new char[] { '\r', '\n', '\0' }) >= 0) return false;
        if (target.StartsWith("-")) return false;
        Uri uri;
        if (!Uri.TryCreate(target, UriKind.Absolute, out uri)) return false;
        if (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps) return true;
        return uri.IsFile && File.Exists(uri.LocalPath);
    }

    static string OpenTargetArgs()
    {
        return openTarget == null ? "" : " --single-argument " + openTarget;
    }

    // The browser's own Settings > Default browser registers it under its own
    // names, starting RooNav.exe directly: links would then open in a profile
    // without Roo's server and settings. Point every such registration at this
    // launcher instead, which opens them in Roo.
    static void RouteBrowserRegistrationThroughLauncher()
    {
        string launcher = Assembly.GetExecutingAssembly().Location;
        using (RegistryKey classes = Registry.CurrentUser.OpenSubKey("Software\\Classes", true))
        {
            if (classes != null)
            {
                foreach (string name in classes.GetSubKeyNames())
                {
                    if (name.StartsWith("RooBrHTML", StringComparison.OrdinalIgnoreCase) ||
                        name.StartsWith("RooBrPDF", StringComparison.OrdinalIgnoreCase))
                        RouteCommand(classes, name + "\\shell\\open\\command", launcher, true);
                }
            }
        }
        using (RegistryKey clients = Registry.CurrentUser.OpenSubKey("Software\\Clients\\StartMenuInternet", true))
        {
            if (clients != null)
            {
                foreach (string name in clients.GetSubKeyNames())
                {
                    if (name.StartsWith("Roo", StringComparison.OrdinalIgnoreCase))
                        RouteCommand(clients, name + "\\shell\\open\\command", launcher, false);
                }
            }
        }
    }

    static void RouteCommand(RegistryKey root, string path, string launcher, bool withTarget)
    {
        using (RegistryKey key = root.OpenSubKey(path, true))
        {
            if (key == null) return;
            string value = key.GetValue("") as string;
            // Only this copy's own browser: another Roo install (or a test copy)
            // keeps its registration.
            if (value == null || value.IndexOf(browserExe, StringComparison.OrdinalIgnoreCase) < 0) return;
            key.SetValue("", "\"" + launcher + "\"" + (withTarget ? " --single-argument %1" : ""));
            Log("pointed " + path + " at Roo.exe");
        }
    }

    static void ResolvePaths()
    {
        here = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        browserExe = Path.Combine(here, "browser\\RooNav.exe");
        resourcesDir = Path.Combine(here, "server\\resources");
        serverExe = Path.Combine(resourcesDir, "bin\\roo-server.exe");
        // Roo 0.0.168 and earlier shipped the server under its pre-rename name.
        legacyServerExe = Path.Combine(resourcesDir, "bin\\browseros_server.exe");
        uvExe = Path.Combine(resourcesDir, "bin\\uv.exe");

        dataRoot = Env("ROO_DATA_ROOT");
        if (dataRoot == null)
            dataRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Roo");
        dataRoot = Path.GetFullPath(dataRoot).TrimEnd('\\');
        profileDir = Env("ROO_PROFILE_DIR");
        profileDir = profileDir == null ? Path.Combine(dataRoot, "profile") : Path.GetFullPath(profileDir).TrimEnd('\\');
        dataDir = Path.Combine(dataRoot, "data");
        executionDir = Path.Combine(dataDir, "execution");
        logDir = Path.Combine(dataRoot, "logs");
    }

    // --- environment ---------------------------------------------------------
    //
    // After an in-app update the old version's update helper starts Roo, with
    // an environment it made itself. 0.0.199 passes registry values unexpanded
    // (ComSpec is literally "%SystemRoot%\system32\cmd.exe", so no agent
    // starts); 0.0.195 passes a short list without the user's own variables,
    // such as API keys. Everything Roo starts inherits its environment, so such
    // an environment is replaced here with the one Windows gives a program
    // started from the Start menu. Any other environment is left alone.
    // Only variable names are logged, never values.

    static readonly string[] EssentialVariables = {
        "SystemRoot", "SystemDrive", "ComSpec", "PATH", "PATHEXT", "TEMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
    };

    // What the update helper sets for itself.
    static readonly string[] UpdateHelperVariables = {
        "ROO_UPDATE_HELPER", "ROO_UPDATE_INSTALLER", "ROO_UPDATE_TARGET", "ROO_UPDATE_LOG", "ROO_UPDATE_RESULT",
        "ROO_UPDATE_RELAUNCH", "ROO_UPDATE_VERSION", "ROO_UPDATE_ALLUSERS",
    };

    static readonly Regex VariableReference = new Regex("%([^%;=]+)%");

    [DllImport("userenv.dll", SetLastError = true)]
    static extern bool CreateEnvironmentBlock(out IntPtr block, IntPtr token, bool inherit);

    [DllImport("userenv.dll")]
    static extern bool DestroyEnvironmentBlock(IntPtr block);

    static void RepairEnvironment()
    {
        try
        {
            string reason = Env("ROO_UPDATE_HELPER") != null ? "started by the update helper" : null;
            foreach (string name in EssentialVariables)
                if (reason == null && Env(name) == null) reason = name + " is missing";
            bool references = false;
            foreach (DictionaryEntry v in Environment.GetEnvironmentVariables())
                if (VariableReference.IsMatch((string)v.Value)) references = true;
            if (reason == null && !references) return;

            Dictionary<string, string> fresh = UserEnvironment();
            if (reason == null) reason = UnexpandedVariable(fresh);
            if (reason == null) return;
            foreach (KeyValuePair<string, string> v in fresh) Environment.SetEnvironmentVariable(v.Key, v.Value);
            foreach (string name in UpdateHelperVariables) Environment.SetEnvironmentVariable(name, null);
            Log("environment rebuilt for this user: " + reason);
        }
        catch (Exception e) { Log("could not check the environment: " + e.Message); }
    }

    // A value may contain "%NAME%" legitimately (Windows expands only some
    // registry values), so it counts as damage only when Windows itself would
    // have expanded that reference.
    static string UnexpandedVariable(Dictionary<string, string> fresh)
    {
        foreach (DictionaryEntry v in Environment.GetEnvironmentVariables())
        {
            string expected;
            if (!fresh.TryGetValue((string)v.Key, out expected)) continue;
            foreach (Match m in VariableReference.Matches((string)v.Value))
                if (fresh.ContainsKey(m.Groups[1].Value) && expected.IndexOf(m.Value, StringComparison.OrdinalIgnoreCase) < 0)
                    return v.Key + " is not expanded";
        }
        return null;
    }

    // The current user's environment as Windows builds it from the registry.
    static Dictionary<string, string> UserEnvironment()
    {
        // Windows takes these two from the calling process and expands the other
        // values with them, so they have to be right first.
        string windows = Path.GetDirectoryName(Environment.SystemDirectory);
        if ((Env("SystemRoot") ?? "%").Contains("%")) Environment.SetEnvironmentVariable("SystemRoot", windows);
        if ((Env("SystemDrive") ?? "%").Contains("%")) Environment.SetEnvironmentVariable("SystemDrive", windows.Substring(0, 2));

        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        IntPtr block;
        using (WindowsIdentity user = WindowsIdentity.GetCurrent())
            if (!CreateEnvironmentBlock(out block, user.Token, false)) throw new System.ComponentModel.Win32Exception();
        try
        {
            IntPtr at = block;
            for (string line = Marshal.PtrToStringUni(at); line.Length > 0; line = Marshal.PtrToStringUni(at))
            {
                int eq = line.IndexOf('=');
                if (eq > 0) result[line.Substring(0, eq)] = line.Substring(eq + 1);
                at = new IntPtr(at.ToInt64() + (line.Length + 1) * 2);
            }
        }
        finally { DestroyEnvironmentBlock(block); }
        return result;
    }

    // While an update runs, a file roo-previous-N.complete says that the version
    // moved to the folder roo-previous-N is the complete one, and that the one in
    // its place is not finished (installer\versions.iss). If the file is still
    // there and Setup is not, the update was cut off, for example by a shutdown:
    // put the previous version back and start it. Without that file nothing in
    // roo-previous-N is ever used. Nothing is deleted here; the next Setup does
    // that. Returns null when there is nothing to do, else Roo's exit code.
    const string SetupMutexName = "Global\\RooSetup-6C1D0F5E-8A3B-4E7A-9D2F-3B7C1A5E9F42";

    static int? RestorePreviousVersion()
    {
        string[] marks = Directory.GetFiles(here, "roo-previous-*.complete");
        if (marks.Length == 0) return null;
        if (SetupRunning())
        {
            // The updater starts Roo when Setup is done. That start must not
            // wait until someone closes this message.
            instance.ReleaseMutex();
            ShowError("Roo is being updated. Try again in a moment.");
            return 1;
        }
        string kept = Path.Combine(here, Path.GetFileNameWithoutExtension(marks[0]));
        string self = Path.Combine(here, "Roo.exe"), previous = Path.Combine(kept, "Roo.exe");
        try
        {
            int n = 1;
            while (Directory.Exists(Path.Combine(here, "roo-old-" + n))) n++;
            string old = Path.Combine(here, "roo-old-" + n);
            Directory.CreateDirectory(old);
            // Which of the files in roo-old-N are Roo's, for the next Setup.
            string list = Path.Combine(kept, "new-files.txt"), listCopy = Path.Combine(old, "roo-files.txt");
            if (File.Exists(list))
            {
                // On a full disk it cannot be copied, but it can be moved.
                try { File.Copy(list, listCopy); }
                catch (Exception) { File.Delete(listCopy); File.Move(list, listCopy); }
            }
            foreach (string part in new[] { "browser", "server", "extension", "app" })
            {
                string from = Path.Combine(kept, part), to = Path.Combine(here, part);
                bool moved = Directory.Exists(from);
                // What stands in the place of a moved folder is unfinished.
                if ((moved || Directory.Exists(from + "-none")) && Directory.Exists(to)) MovePatiently(to, Path.Combine(old, part));
                if (moved) MovePatiently(from, to);
            }
            if (File.Exists(previous) && !SameFile(previous, self))
            {
                // A running program can't be replaced, but it can be renamed.
                // Renaming also works on a full disk.
                File.Move(self, Path.Combine(old, "Roo.exe"));
                try { File.Move(previous, self); }
                catch (Exception) { File.Move(Path.Combine(old, "Roo.exe"), self); throw; }
            }
            File.Delete(marks[0]);
        }
        catch (Exception e)
        {
            Log("could not put the previous version back: " + e.Message);
            ShowError("The last update of Roo was interrupted. Run the Roo installer again to finish it.");
            return 1;
        }
        Log("an update was cut off; put the previous version back");
        StartProcess(self, ArgumentsAsGiven(), here, false);
        return 0;
    }

    // A virus scanner or a search indexer can hold a file for a moment.
    static void MovePatiently(string from, string to)
    {
        for (int i = 0; ; i++)
        {
            try { Directory.Move(from, to); return; }
            catch (Exception) { if (i == 10) throw; }
            Thread.Sleep(300);
        }
    }

    static bool SameFile(string a, string b)
    {
        return File.Exists(b) && new FileInfo(a).Length == new FileInfo(b).Length &&
            File.ReadAllBytes(a).SequenceEqual(File.ReadAllBytes(b));
    }

    // This program's command line without the program itself.
    static string ArgumentsAsGiven()
    {
        string line = Environment.CommandLine;
        int end = line.StartsWith("\"") ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
        return end <= 0 ? "" : line.Substring(end).TrimStart();
    }

    // Whoever closed Roo for an update left this file in the profile folder:
    // the next start brings the tabs back, whatever the startup setting is.
    // When it can't be removed the tabs stay closed, or every start would
    // restore them.
    static bool RestoreTabsOnce()
    {
        try
        {
            bool updated = UpdatedByOlderRoo();
            string marker = Path.Combine(profileDir, "restore-tabs-once");
            if (!File.Exists(marker) && !updated) return false;
            File.Delete(marker);
        }
        catch (Exception e) { Log("could not restore the tabs: " + e.Message); return false; }
        Log("Roo was closed for an update; restoring its tabs");
        return true;
    }

    // The updater of Roo 0.0.200 and earlier leaves no such file, only its
    // result, written after Setup finished. True once per result, so an update
    // by a newer Roo does not restore the tabs at two starts.
    static bool UpdatedByOlderRoo()
    {
        string result = Path.Combine(Env("ROO_UPDATES_DIR") ?? Path.Combine(dataRoot, "updates"), "last-install.json");
        string setup = Path.Combine(here, "unins000.dat"), seen = Path.Combine(dataRoot, "tabs-restored-after");
        if (!File.Exists(result) || !File.Exists(setup)) return false;
        string text = File.ReadAllText(result);
        if (!text.Contains("\"result\":\"ok\"") || File.GetLastWriteTimeUtc(result) < File.GetLastWriteTimeUtc(setup)) return false;
        if (File.Exists(seen) && File.ReadAllText(seen) == text) return false;
        WriteUtf8(seen, text);
        return true;
    }

    static bool SetupRunning()
    {
        try
        {
            Mutex setup;
            if (!Mutex.TryOpenExisting(SetupMutexName, out setup)) return false;
            setup.Dispose();
            return true;
        }
        catch (UnauthorizedAccessException) { return true; } // an elevated Setup
    }

    static int Run()
    {
        try { RouteBrowserRegistrationThroughLauncher(); }
        catch (Exception e) { Log("could not check the browser registration: " + e.Message); }

        // A server left behind by an earlier session still holds its port.
        KillStrayServers(serverExe);
        KillStrayServers(legacyServerExe);

        int? restored = RestorePreviousVersion();
        if (restored != null) return restored.Value;

        // Only now: the previous version would fill its logs again after they were
        // cleared, and a log given another name first would never be cleared.
        ClearOldLogs();
        StartNewLogWhenLarge("launcher.log");
        StartNewLogWhenLarge("server.log");

        if (!File.Exists(browserExe)) throw new FileNotFoundException("The browser is missing: " + browserExe);
        if (!File.Exists(serverExe)) throw new FileNotFoundException("The server is missing: " + serverExe);

        serverPort = FreePort(EnvInt("ROO_SERVER_PORT", DefaultServerPort), -1);
        cdpPort = FreePort(EnvInt("ROO_CDP_PORT", DefaultCdpPort), serverPort);
        if (serverPort < 0) { ShowError("Roo found no free port for its local server."); return 1; }
        if (cdpPort < 0) { ShowError("Roo found no free debugging port."); return 1; }
        Log("ports: server " + serverPort + ", cdp " + cdpPort);

        // First run: mark onboarding complete before the browser starts, so it
        // does not show its own setup screen; Roo opens the assistant's setup
        // page instead.
        string prefs = Path.Combine(profileDir, "Default\\Preferences");
        if (!File.Exists(prefs))
        {
            Directory.CreateDirectory(Path.GetDirectoryName(prefs));
            WriteUtf8(prefs, "{\"roo\":{\"onboarding_completed\":true}}");
        }
        MigrateLegacyExtensionStorage();
        RewriteLegacyIdsInSessions();

        var args = new List<string> {
            "--user-data-dir=" + profileDir,
            "--remote-debugging-port=" + cdpPort,
            "--roo-cdp-port=" + cdpPort,
            "--disable-roo-server",
            "--disable-updates",
            "--disable-roo-server-updater",
            "--roo-server-port=" + serverPort,
            "--roo-mcp-port=" + serverPort,
            "--roo-proxy-port=" + serverPort,
            "--roo-extensions-url=about:blank",
            "--no-first-run",
            // The 0.0.182 Windows browser was built without
            // disable_fieldtrial_testing_config, so Chromium's test experiments
            // were on (the half-finished Extensions menu among them). The Mac
            // build has them off; this matches it until the browser is rebuilt.
            "--disable-field-trial-config",
        };
        if (RestoreTabsOnce()) args.Add("--roo-restore-tabs-once");
        var line = new StringBuilder();
        foreach (string a in args) { if (line.Length > 0) line.Append(' '); line.Append(Quote(a)); }
        string extra = Env("ROO_EXTRA_BROWSER_ARGS");
        if (extra != null) line.Append(' ').Append(extra);
        line.Append(browserSwitches);
        // Last: everything after --single-argument is the one page to open.
        line.Append(OpenTargetArgs());

        // Stamp the shortcuts first, so the browser's windows match them from
        // the start. The wait is bounded in case the shell is slow.
        StampShortcutsInBackground().Join(2000);
        Process browser = StartProcess(browserExe, line.ToString(), Path.GetDirectoryName(browserExe), false);
        Log("browser started, pid " + browser.Id);

        bool cdpReady = false;
        for (int i = 0; i < 240; i++)
        {
            if (browser.HasExited) break;
            if (HttpGet("http://127.0.0.1:" + cdpPort + "/json/version", 1000) != null) { cdpReady = true; break; }
            Thread.Sleep(250);
        }
        if (!cdpReady)
        {
            if (browser.HasExited && ProfileInUse())
            {
                // Another browser already had this profile and took the request.
                Log("the profile is open in another browser process; handed over");
                return 0;
            }
            ShowError("Roo's browser did not open its debugging port " + cdpPort + ".");
            return 1;
        }

        // The sidecar config is generated on every launch so the install stays
        // relocatable. UTF-8 without a BOM: the server rejects a BOM.
        string configPath = Path.Combine(dataRoot, "server.config.json");
        WriteUtf8(configPath,
            "{\n" +
            "  \"ports\": { \"server\": " + serverPort + ", \"cdp\": " + cdpPort + ", \"proxy\": " + serverPort + " },\n" +
            "  \"directories\": {\n" +
            "    \"resources\": " + Json(resourcesDir) + ",\n" +
            "    \"execution\": " + Json(executionDir) + "\n" +
            "  },\n" +
            "  \"flags\": { \"allow_remote_in_mcp\": false },\n" +
            "  \"instance\": {\n" +
            "    \"client_id\": \"roo\",\n" +
            "    \"install_id\": \"roo-desktop\",\n" +
            "    \"roo_version\": " + Json(RooVersion) + ",\n" +
            "    \"chromium_version\": " + Json(ChromiumVersion) + "\n" +
            "  }\n" +
            "}\n");

        WarmAcpAdapters();

        serverLog = new StreamWriter(new FileStream(Path.Combine(logDir, "server.log"), FileMode.Append, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false));
        serverLog.AutoFlush = true;
        StartServer(configPath);

        bool healthy = false;
        int starts = 1;
        for (int i = 0; i < 120; i++)
        {
            bool waited = browserSilent;
            if (BrowserIsSilent())
            {
                // The server waits for the browser, so that time is not the server's.
                if (BrowserClosed(browser)) { Log("browser closed"); return 0; }
                Thread.Sleep(2000);
                i = -1;
                continue;
            }
            if (server.HasExited)
            {
                // Tried again like a server that stops later on (below).
                if (!waited)
                {
                    if (starts > 5) break;
                    Log("server exited while starting (code " + server.ExitCode + "); restarting (attempt " + starts + ")");
                    Thread.Sleep(starts * 1000);
                    starts++;
                }
                StartServer(configPath);
            }
            if (HttpGet("http://127.0.0.1:" + serverPort + "/health", 1000) != null) { healthy = true; break; }
            Thread.Sleep(250);
        }
        if (!healthy)
        {
            StopServer();
            ShowError("Roo could not start its local server on port " + serverPort + ". See " + Path.Combine(logDir, "server.log") + ".");
            return 1;
        }
        Log("server healthy, pid " + server.Id);

        OpenSetupIfNeeded();

        // Keep the server up for as long as the browser is open. If it exits,
        // every task loses its agent, so start it again; interrupted runs resume
        // on their own. The server ends itself when the browser stops
        // answering, which is no fault of the server: it is started once the
        // browser answers again, however long that takes. Other restarts back
        // off, and a server that keeps dying is reported once instead of
        // restarted forever. The browser can also restart itself
        // (chrome://restart, applying a setting): its process then changes, but
        // the profile stays locked, so keep going.
        int restarts = 0;
        DateTime lastRestart = DateTime.MinValue;
        bool gaveUp = false;
        while (true)
        {
            if (BrowserClosed(browser)) break;
            if (!gaveUp && server.HasExited)
            {
                bool waited = browserSilent;
                if (BrowserIsSilent()) { Thread.Sleep(2000); continue; }
                if (waited) { StartServer(configPath); continue; }
                DateTime now = DateTime.UtcNow;
                if ((now - lastRestart).TotalSeconds > 600) restarts = 0;
                restarts++;
                if (restarts > 5)
                {
                    gaveUp = true;
                    ShowError("Roo's local server keeps stopping. See " + Path.Combine(logDir, "server.log") + ".");
                    continue;
                }
                Log("server exited (code " + server.ExitCode + "); restarting (attempt " + restarts + ")");
                Thread.Sleep(restarts * 1000);
                lastRestart = now;
                StartServer(configPath);
            }
            Thread.Sleep(2000);
        }
        Log("browser closed");
        return 0;
    }

    static bool BrowserClosed(Process browser)
    {
        if (!browser.HasExited || ProfileInUse()) return false;
        // A restarting browser can leave the profile unlocked for a moment
        // before the new process takes it.
        Thread.Sleep(3000);
        return !ProfileInUse();
    }

    // True while the browser does not answer, as when it hangs; the server gets
    // no answer then either. browserSilent keeps the last result.
    static bool browserSilent;
    static bool BrowserIsSilent()
    {
        bool silent = HttpGet("http://127.0.0.1:" + cdpPort + "/json/version", 2000) == null;
        if (silent != browserSilent) Log(silent ? "the browser does not answer; waiting for it" : "the browser answers again");
        browserSilent = silent;
        return silent;
    }

    static void StartServer(string configPath)
    {
        var psi = new ProcessStartInfo(serverExe, "--config " + Quote(configPath));
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.WorkingDirectory = dataDir;
        psi.EnvironmentVariables["NODE_ENV"] = "production";
        // ROO_DIR keeps the server's state (db\roo.sqlite) under Roo's data root.
        psi.EnvironmentVariables["ROO_DIR"] = dataDir;
        psi.EnvironmentVariables.Remove("BROWSEROS_DIR");
        // With this the server moves connected apps to this session's port.
        psi.EnvironmentVariables["ROO_MCP_PUBLIC_URL"] = "http://127.0.0.1:" + serverPort + "/mcp";
        // Requests from Roo's panel carry this origin.
        string trusted = Env("ROO_TRUSTED_ORIGINS");
        psi.EnvironmentVariables["ROO_TRUSTED_ORIGINS"] = trusted ?? ("chrome-extension://" + ExtensionId);
        // The server looks for "uv" beside itself; on Windows the file is uv.exe.
        if (File.Exists(uvExe) && Env("ROO_UV_PATH") == null)
            psi.EnvironmentVariables["ROO_UV_PATH"] = uvExe;
        var p = new Process();
        p.StartInfo = psi;
        p.OutputDataReceived += delegate (object s, DataReceivedEventArgs e) { WriteServerLog(e.Data); };
        p.ErrorDataReceived += delegate (object s, DataReceivedEventArgs e) { WriteServerLog(e.Data); };
        p.Start();
        p.BeginOutputReadLine();
        p.BeginErrorReadLine();
        server = p;
        Log("server started, pid " + p.Id);
    }

    static void WriteServerLog(string text)
    {
        if (text == null) return;
        lock (logLock)
        {
            try { serverLog.WriteLine(text); } catch (Exception) { }
        }
    }

    static void StopServer()
    {
        if (server == null) return;
        try
        {
            if (!server.HasExited)
            {
                Log("stopping the server");
                KillTree(server.Id);
                server.WaitForExit(5000);
            }
        }
        catch (Exception e) { Log("stopping the server: " + e.Message); }
        server = null;
    }

    static void KillStrayServers(string path)
    {
        string name = Path.GetFileNameWithoutExtension(path);
        foreach (Process p in Process.GetProcessesByName(name))
        {
            try
            {
                if (string.Equals(p.MainModule.FileName, path, StringComparison.OrdinalIgnoreCase))
                {
                    Log("stopping a server left from an earlier session, pid " + p.Id);
                    KillTree(p.Id);
                }
            }
            catch (Exception) { }
        }
    }

    static void KillTree(int pid)
    {
        Process k = StartProcess(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/PID " + pid + " /T /F", null, true);
        k.WaitForExit(10000);
    }

    // Opens the assistant's setup page while nothing is configured.
    static void OpenSetupIfNeeded()
    {
        string marker = Path.Combine(dataRoot, "setup-shown");
        bool needsSetup = !File.Exists(marker);
        if (!needsSetup)
        {
            string providers = HttpGet("http://127.0.0.1:" + serverPort + "/providers", 2000) ?? "";
            string agents = HttpGet("http://127.0.0.1:" + serverPort + "/agents", 2000) ?? "";
            needsSetup = CountIds(providers) == 0 && CountIds(agents) == 0;
        }
        if (!needsSetup) return;

        string prefix = "chrome-extension://" + ExtensionId + "/";
        bool ready = false;
        for (int i = 0; i < 120 && !ready; i++)
        {
            string targets = HttpGet("http://127.0.0.1:" + cdpPort + "/json/list", 2000);
            if (targets != null && targets.Contains(prefix)) ready = true;
            else Thread.Sleep(250);
        }
        if (!ready) { Log("the extension did not load; setup page not opened"); return; }
        string url = prefix + "app.html%23/onboarding/ai";
        for (int i = 0; i < 120; i++)
        {
            if (HttpRequest("PUT", "http://127.0.0.1:" + cdpPort + "/json/new?" + url, 2000) != null)
            {
                File.WriteAllText(marker, "");
                Log("opened the setup page");
                return;
            }
            Thread.Sleep(250);
        }
    }

    static int CountIds(string json)
    {
        return Regex.Matches(json, "\"id\"").Count;
    }

    // The Claude and Codex agents run their ACP adapters through npx. Warm both
    // once per package version, in the background, so the first message to
    // either agent does not wait on (or fail in) a cold npx cache.
    // --- upgrade from Roo 0.0.169 and earlier -----------------------------------
    //
    // Those builds installed the assistant extension as the browser's bundled
    // extension, id ljjkjdepjbhlhpenddldhcilghgpbjhl. This one loads it unpacked
    // with the fixed id it has on macOS (ExtensionId), so its settings
    // (chrome.storage: MCP servers, personalization, workspace folders, theme,
    // voice and starter prompts) would start empty. Worse, the browser drops the
    // old bundled extension once nothing lists it any more, and deletes its
    // storage with it. So before the browser first starts, copy that storage to
    // the new id, once, and keep a second copy outside the profile. Nothing is
    // moved or deleted; providers, agents and conversations live in the
    // server's data folder and need no migration.
    const string LegacyExtensionId = "ljjkjdepjbhlhpenddldhcilghgpbjhl";
    static readonly string[] ExtensionStores = { "Local Extension Settings", "Sync Extension Settings" };

    // Every profile folder in the browser's user data dir ("Default",
    // "Profile 1", ...): the ones that have a Preferences file.
    static List<string> ProfileFolders()
    {
        var found = new List<string>();
        if (!Directory.Exists(profileDir)) return found;
        foreach (string dir in Directory.GetDirectories(profileDir))
            if (File.Exists(Path.Combine(dir, "Preferences"))) found.Add(dir);
        return found;
    }

    static void MigrateLegacyExtensionStorage()
    {
        foreach (string folder in ProfileFolders()) MigrateLegacyExtensionStorage(folder);
    }

    static void MigrateLegacyExtensionStorage(string folder)
    {
        string name = Path.GetFileName(folder);
        foreach (string store in ExtensionStores)
        {
            string from = Path.Combine(folder, store + "\\" + LegacyExtensionId);
            string to = Path.Combine(folder, store + "\\" + ExtensionId);
            if (!Directory.Exists(from) || Directory.Exists(to)) continue;
            try
            {
                // Default keeps the backup path earlier builds used.
                string backup = Path.Combine(dataRoot, "backup\\extension-" + LegacyExtensionId + "\\" +
                    (name == "Default" ? "" : name + "\\") + store);
                if (!Directory.Exists(backup)) CopyDirectory(from, backup);
                // Copy to a temporary name and rename, so a copy cut short by a
                // crash is redone next time instead of passing for a finished one.
                string partial = to + ".migrating";
                if (Directory.Exists(partial)) Directory.Delete(partial, true);
                CopyDirectory(from, partial);
                Directory.Move(partial, to);
                Log("copied the extension's " + store + " from " + LegacyExtensionId + " to " + ExtensionId + " (backup in " + backup + ")");
            }
            catch (Exception e)
            {
                Log("could not copy the extension's " + store + ": " + e.Message);
            }
        }
    }

    // Tabs restored from an older install still point at the old id
    // (chrome-extension://ljjk.../sidepanel.html and so on). Nothing is
    // installed under that id any more, so the browser would show each of them
    // as blocked. Before the browser first starts after the upgrade, rewrite
    // the old id to the new one in the saved sessions, once. Both ids have 32
    // characters, so the session files keep their layout; the id is replaced
    // where it is stored as UTF-8 (URLs) and as UTF-16 (titles, state). Each
    // file changed is copied to the backup folder first.
    static readonly string[] LegacyIds = { LegacyExtensionId };
    const string SessionsMarker = "sessions-extension-id-rewritten";

    static void RewriteLegacyIdsInSessions()
    {
        string marker = Path.Combine(dataRoot, SessionsMarker);
        if (File.Exists(marker)) return;
        bool ok = true;
        foreach (string folder in ProfileFolders())
        {
            var files = new List<string>();
            string sessions = Path.Combine(folder, "Sessions");
            if (Directory.Exists(sessions)) files.AddRange(Directory.GetFiles(sessions));
            foreach (string legacy in new[] { "Current Session", "Current Tabs", "Last Session", "Last Tabs" })
            {
                string f = Path.Combine(folder, legacy);
                if (File.Exists(f)) files.Add(f);
            }
            foreach (string file in files)
            {
                try
                {
                    byte[] data = File.ReadAllBytes(file);
                    int count = 0;
                    foreach (string id in LegacyIds)
                    {
                        count += ReplaceAll(data, Encoding.ASCII.GetBytes(id), Encoding.ASCII.GetBytes(ExtensionId));
                        count += ReplaceAll(data, Encoding.Unicode.GetBytes(id), Encoding.Unicode.GetBytes(ExtensionId));
                    }
                    if (count == 0) continue;
                    string backup = Path.Combine(dataRoot, "backup\\sessions\\" + Path.GetFileName(folder) + "\\" + Path.GetFileName(file));
                    Directory.CreateDirectory(Path.GetDirectoryName(backup));
                    if (!File.Exists(backup)) File.Copy(file, backup);
                    string partial = file + ".rewriting";
                    File.WriteAllBytes(partial, data);
                    File.Copy(partial, file, true);
                    File.Delete(partial);
                    Log("rewrote " + count + " old extension id(s) in " + file + " (backup in " + backup + ")");
                }
                catch (Exception e)
                {
                    ok = false;
                    Log("could not rewrite old extension ids in " + file + ": " + e.Message);
                }
            }
        }
        // A failure is retried on the next start; success is not repeated.
        if (ok)
        {
            try { File.WriteAllText(marker, DateTime.UtcNow.ToString("o")); }
            catch (Exception e) { Log("could not write " + marker + ": " + e.Message); }
        }
    }

    // Replaces every occurrence of find (same length as repl) in data, in
    // place; returns how many were replaced.
    static int ReplaceAll(byte[] data, byte[] find, byte[] repl)
    {
        int count = 0;
        for (int i = 0; i + find.Length <= data.Length; i++)
        {
            int j = 0;
            while (j < find.Length && data[i + j] == find[j]) j++;
            if (j < find.Length) continue;
            Buffer.BlockCopy(repl, 0, data, i, repl.Length);
            count++;
            i += find.Length - 1;
        }
        return count;
    }

    static void CopyDirectory(string from, string to)
    {
        Directory.CreateDirectory(to);
        foreach (string file in Directory.GetFiles(from))
            File.Copy(file, Path.Combine(to, Path.GetFileName(file)), true);
        foreach (string dir in Directory.GetDirectories(from))
            CopyDirectory(dir, Path.Combine(to, Path.GetFileName(dir)));
    }

    static void WarmAcpAdapters()
    {
        var t = new Thread(delegate ()
        {
            foreach (string[] adapter in AcpAdapters)
            {
                try
                {
                    string name = adapter[0], spec = adapter[1];
                    string dir = Path.Combine(dataRoot, "acp-warm");
                    string marker = Path.Combine(dir, name + "@" + spec.Substring(spec.LastIndexOf('@') + 1));
                    if (File.Exists(marker)) continue;
                    Directory.CreateDirectory(dir);
                    Process p = StartProcess(Path.Combine(Environment.SystemDirectory, "cmd.exe"),
                        "/d /s /c \"npx -y \"" + spec + "\" --version\"", dataDir, true);
                    if (!p.WaitForExit(300000)) { KillTree(p.Id); continue; }
                    if (p.ExitCode != 0) continue;
                    foreach (string old in Directory.GetFiles(dir, name + "*")) File.Delete(old);
                    File.WriteAllText(marker, "");
                }
                catch (Exception e) { Log("warming " + adapter[0] + ": " + e.Message); }
            }
        });
        t.IsBackground = true;
        t.Start();
    }

    // --- taskbar identity ----------------------------------------------------
    //
    // Windows groups taskbar buttons, pins and toast notifications by
    // AppUserModelID. The browser gives its windows the id Chromium derives
    // from the install mode ("Roo-Browser"), a per-user suffix unless Roo is
    // installed in Program Files, and the profile path (shell_util.cc,
    // GetBrowserModelId and BuildAppUserModelId). When a
    // Start-menu shortcut carries the same id, pinning a Roo window pins that
    // shortcut, which runs this launcher; otherwise the pin would start the bare
    // browser with no flags and no profile. Toasts also take the shortcut's
    // name and icon. The id depends on the user's SID, so it is computed here
    // and written into the installer's shortcuts on launch.

    const string AppIdBase = "Roo-Browser";
    const int MaxAppModelIdLength = 64;

    static string BrowserAppUserModelId()
    {
        string browserId = AppIdBase;
        if (!InProgramFiles(here))
        {
            string sid = System.Security.Principal.WindowsIdentity.GetCurrent().User.Value;
            byte[] md5;
            using (var h = MD5.Create()) md5 = h.ComputeHash(Encoding.ASCII.GetBytes(sid));
            browserId += "." + Base32(md5);
        }
        if (browserId.Length > MaxAppModelIdLength) browserId = BuildAppUserModelId(new string[] { browserId });
        var profile = new StringBuilder();
        foreach (char c in Path.GetFileName(profileDir) + ".Default")
            if ((c < 128 && char.IsLetterOrDigit(c)) || c == '.') profile.Append(c);
        return BuildAppUserModelId(new string[] { browserId, profile.ToString() });
    }

    // The browser's own test for an all-users install (PathIsInProgramFiles in
    // install_static/product_install_details.cc).
    static bool InProgramFiles(string folder)
    {
        foreach (string name in new string[] { "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432" })
        {
            string parent = Env(name);
            if (parent == null) continue;
            if (folder.StartsWith(parent.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    static string BuildAppUserModelId(string[] components)
    {
        int max = (MaxAppModelIdLength - (components.Length - 1)) / components.Length;
        var id = new StringBuilder();
        for (int i = 0; i < components.Length; i++)
        {
            if (i > 0) id.Append('.');
            string c = components[i];
            if (c.Length > max)
            {
                id.Append(c, 0, max / 2);
                id.Append(c.Substring(c.Length - (max + 1) / 2));
            }
            else id.Append(c);
        }
        return id.ToString().Replace(' ', '_');
    }

    static string Base32(byte[] data)
    {
        const string alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
        var sb = new StringBuilder();
        int buffer = 0, bits = 0;
        foreach (byte b in data)
        {
            buffer = ((buffer << 8) | b) & 0xFFFF;
            bits += 8;
            while (bits >= 5) { sb.Append(alphabet[(buffer >> (bits - 5)) & 31]); bits -= 5; }
        }
        if (bits > 0) sb.Append(alphabet[(buffer << (5 - bits)) & 31]);
        return sb.ToString();
    }

    static Thread StampShortcutsInBackground()
    {
        var t = new Thread(delegate ()
        {
            try
            {
                string appId = BrowserAppUserModelId();
                Log("browser taskbar id " + appId);
                string launcher = Path.Combine(here, "Roo.exe");
                string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                string commonPrograms = Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms);
                // An all-users install puts Roo.lnk in the common Start menu,
                // which this user cannot write. A copy in their own Start menu
                // gives the taskbar pin a shortcut that runs Roo.exe.
                string own = Path.Combine(programs, "Roo.lnk");
                string shared = Path.Combine(commonPrograms, "Roo.lnk");
                if (programs.Length > 0 && commonPrograms.Length > 0 && !File.Exists(own) && File.Exists(shared))
                {
                    try { File.Copy(shared, own); }
                    catch (Exception e) { Log("shortcut copy: " + e.Message); }
                }
                var links = new List<string>();
                foreach (string dir in new string[] {
                    programs,
                    Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory) })
                {
                    string lnk = Path.Combine(dir, "Roo.lnk");
                    if (File.Exists(lnk)) links.Add(lnk);
                }
                // A pinned taskbar shortcut can have any name; StampShortcut
                // only changes the ones that start this Roo.
                string pinned = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    "Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar");
                if (Directory.Exists(pinned)) links.AddRange(Directory.GetFiles(pinned, "*.lnk"));
                foreach (string lnk in links)
                {
                    try { StampShortcut(lnk, launcher, appId); }
                    catch (Exception e) { Log("shortcut app id for " + lnk + ": " + e.Message); }
                }
            }
            catch (Exception e) { Log("shortcut app id: " + e.Message); }
        });
        t.IsBackground = true;
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        return t;
    }

    // Sets System.AppUserModel.ID on a shortcut that points at this launcher.
    // A window pinned while no shortcut had its id left a pin that starts the
    // bare browser, with an empty profile and no agent; that pin gets this
    // launcher as its target. One with arguments (a web app) is left alone.
    static void StampShortcut(string lnk, string launcher, string appId)
    {
        object link = new CShellLink();
        try
        {
            var file = (IPersistFile)link;
            file.Load(lnk, 2 /* STGM_READWRITE */);
            var target = new StringBuilder(1024);
            var shell = (IShellLinkW)link;
            shell.GetPath(target, target.Capacity, IntPtr.Zero, 0);
            if (target.Length == 0) return;
            string path = Path.GetFullPath(target.ToString());
            bool bare = string.Equals(path, Path.Combine(here, "browser\\RooNav.exe"), StringComparison.OrdinalIgnoreCase);
            if (bare)
            {
                var arguments = new StringBuilder(1024);
                shell.GetArguments(arguments, arguments.Capacity);
                if (arguments.ToString().Trim().Length > 0) return;
                shell.SetPath(launcher);
                shell.SetWorkingDirectory(here);
                string icon = Path.Combine(here, "roo.ico");
                shell.SetIconLocation(File.Exists(icon) ? icon : launcher, 0);
            }
            else if (!string.Equals(path, launcher, StringComparison.OrdinalIgnoreCase)) return;
            var store = (IPropertyStore)link;
            var key = new PropertyKey { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
            PropVariant current;
            store.GetValue(ref key, out current);
            string existing = current.vt == 31 ? Marshal.PtrToStringUni(current.p) : null;
            if (existing == appId && !bare) return;
            var value = new PropVariant { vt = 31, p = Marshal.StringToCoTaskMemUni(appId) };
            try
            {
                store.SetValue(ref key, ref value);
                store.Commit();
                file.Save(lnk, true);
                // Explorer keeps the old id of a pin until it is told.
                SHChangeNotify(0x2000 /* SHCNE_UPDATEITEM */, 0x3005 /* SHCNF_PATHW | SHCNF_FLUSHNOWAIT */, lnk, IntPtr.Zero);
                Log((bare ? "made start Roo.exe: " : "set the taskbar id on ") + lnk);
            }
            finally { Marshal.FreeCoTaskMem(value.p); }
        }
        finally { Marshal.ReleaseComObject(link); }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    static extern void SHChangeNotify(int eventId, uint flags, string path, IntPtr unused);

    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    class CShellLink { }

    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder file, int cch, IntPtr findData, uint flags);
        void GetIDList(out IntPtr idList);
        void SetIDList(IntPtr idList);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder name, int cch);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder dir, int cch);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string dir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int cch);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
        void GetHotkey(out ushort hotkey);
        void SetHotkey(ushort hotkey);
        void GetShowCmd(out int show);
        void SetShowCmd(int show);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder icon, int cch, out int index);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string icon, int index);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
        void Resolve(IntPtr window, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string file);
    }

    [ComImport, Guid("0000010b-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPersistFile
    {
        void GetClassID(out Guid clsid);
        [PreserveSig] int IsDirty();
        void Load([MarshalAs(UnmanagedType.LPWStr)] string file, uint mode);
        void Save([MarshalAs(UnmanagedType.LPWStr)] string file, [MarshalAs(UnmanagedType.Bool)] bool remember);
        void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string file);
        void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string file);
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore
    {
        void GetCount(out uint count);
        void GetAt(uint index, out PropertyKey key);
        void GetValue(ref PropertyKey key, out PropVariant value);
        void SetValue(ref PropertyKey key, ref PropVariant value);
        void Commit();
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PropertyKey { public Guid fmtid; public uint pid; }

    // PROPVARIANT, enough of it for VT_LPWSTR (x64 layout, 24 bytes).
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    struct PropVariant { [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public IntPtr p; }

    // --- helpers -------------------------------------------------------------

    // True while a browser process holds this profile. Chromium keeps
    // <profile>\lockfile open, without write sharing, for as long as it runs.
    static bool ProfileInUse()
    {
        string lockFile = Path.Combine(profileDir, "lockfile");
        if (!File.Exists(lockFile)) return false;
        try
        {
            using (new FileStream(lockFile, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) { }
            return false;
        }
        catch (IOException) { return true; }
        catch (UnauthorizedAccessException) { return true; }
    }

    static int FreePort(int start, int avoid)
    {
        // Only ever bind loopback here. A test listener on 0.0.0.0 makes
        // Windows Firewall ask the user to allow Roo on the network, so
        // ports taken on other interfaces are read from the system instead.
        var taken = ListeningPorts();
        for (int port = start; port < start + 100 && port < 65536; port++)
        {
            if (port != avoid && !taken.Contains(port) && CanBind(IPAddress.Loopback, port)) return port;
        }
        // Windows can reserve whole blocks of ports (Hyper-V, WSL, Docker),
        // sometimes covering this entire range. Let the system pick one.
        for (int attempt = 0; attempt < 5; attempt++)
        {
            int port = SystemAssignedPort();
            if (port > 0 && port != avoid && !taken.Contains(port))
            {
                Log("ports near " + start + " are unavailable; using " + port);
                return port;
            }
        }
        return -1;
    }

    static HashSet<int> ListeningPorts()
    {
        var ports = new HashSet<int>();
        try
        {
            foreach (var endpoint in IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners())
                ports.Add(endpoint.Port);
        }
        catch (NetworkInformationException) { }
        return ports;
    }

    static int SystemAssignedPort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        try
        {
            listener.Start();
            return ((IPEndPoint)listener.LocalEndpoint).Port;
        }
        catch (SocketException) { return -1; }
        finally { try { listener.Stop(); } catch (Exception) { } }
    }

    static bool CanBind(IPAddress address, int port)
    {
        var listener = new TcpListener(address, port);
        try
        {
            listener.ExclusiveAddressUse = true;
            listener.Start();
            return true;
        }
        catch (SocketException) { return false; }
        finally { try { listener.Stop(); } catch (Exception) { } }
    }

    static string HttpGet(string url, int timeoutMs)
    {
        return HttpRequest("GET", url, timeoutMs);
    }

    static string HttpRequest(string method, string url, int timeoutMs)
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = method;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.Proxy = null;
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                return reader.ReadToEnd();
            }
        }
        catch (Exception) { return null; }
    }

    static Process StartProcess(string file, string arguments, string workingDir, bool hidden)
    {
        var psi = new ProcessStartInfo(file, arguments);
        psi.UseShellExecute = false;
        psi.CreateNoWindow = hidden;
        if (workingDir != null) psi.WorkingDirectory = workingDir;
        return Process.Start(psi);
    }

    // Quotes one argument for CommandLineToArgvW / the MSVC runtime.
    static string Quote(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return arg;
        var sb = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { sb.Append('\\', slashes * 2 + 1); sb.Append('"'); }
            else { sb.Append('\\', slashes); sb.Append(c); }
            slashes = 0;
        }
        sb.Append('\\', slashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    static string Json(string s)
    {
        var sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            if (c == '\\' || c == '"') sb.Append('\\').Append(c);
            else if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }

    static void WriteUtf8(string path, string text)
    {
        File.WriteAllText(path, text, new UTF8Encoding(false));
    }

    static string ShortHash(string s)
    {
        using (var sha = SHA256.Create())
        {
            byte[] h = sha.ComputeHash(Encoding.UTF8.GetBytes(s));
            return BitConverter.ToString(h, 0, 8).Replace("-", "").ToLowerInvariant();
        }
    }

    static string Env(string name)
    {
        string v = Environment.GetEnvironmentVariable(name);
        return string.IsNullOrWhiteSpace(v) ? null : v.Trim();
    }

    static int EnvInt(string name, int fallback)
    {
        int v;
        return int.TryParse(Env(name), out v) && v > 0 && v < 65536 ? v : fallback;
    }

    static void Log(string message)
    {
        if (logDir == null) return;
        lock (logLock)
        {
            try
            {
                Directory.CreateDirectory(logDir);
                File.AppendAllText(Path.Combine(logDir, "launcher.log"),
                    "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + message + "\r\n");
            }
            catch (Exception) { }
        }
    }

    // Keeps a log and the one before it (server.old.log), so logs can't fill the disk.
    static void StartNewLogWhenLarge(string name)
    {
        try
        {
            string log = Path.Combine(logDir, name), old = Path.ChangeExtension(log, ".old.log");
            if (!File.Exists(log) || new FileInfo(log).Length < 10 * 1024 * 1024) return;
            File.Delete(old);
            File.Move(log, old);
        }
        catch (Exception e) { Log("could not start a new " + name + ": " + e.Message); }
    }

    // Logs of 0.0.200 and earlier can hold text an agent printed. Each is cleared
    // once, while neither Roo nor its server runs. The marker names those still to
    // be cleared, so the next start tries only them again, or says "all cleared".
    // One that is empty or a link says nothing, and it is replaced as a whole:
    // never half written, never through a link. Nothing is deleted in a folder that
    // is a link: what it leads to may not be Roo's. Keep this equal to the part of
    // launch.sh that does the same (build-macos.sh).
    static void ClearOldLogs()
    {
        string marker = Path.Combine(dataRoot, "old-logs-cleared");
        var names = new string[] {
            "launcher.log", "server.log",
            "roo-server.log", "roo-server.log.old", "browseros-server.log", "browseros-server.log.old",
        };
        string report = "cleared the logs of earlier versions";
        lock (logLock)
        {
            try
            {
                var due = new List<string>();
                if (File.Exists(marker) && !IsLink(marker)) due.AddRange(File.ReadAllLines(marker));
                if (due.Contains("all cleared")) return;
                if (due.Count == 0)
                {
                    due.AddRange(names);
                    ReplaceFile(marker, due);
                }
                var left = new List<string>();
                foreach (string name in names)
                {
                    if (!due.Contains(name)) continue;
                    string folder = name == "launcher.log" || name == "server.log" ? logDir : executionDir;
                    try
                    {
                        if (IsLink(folder))
                        {
                            report += "; left " + name + " alone, as " + folder + " is a link";
                            continue;
                        }
                        File.Delete(Path.Combine(folder, name));
                    }
                    catch (Exception e)
                    {
                        left.Add(name);
                        report += "; could not clear " + name + ": " + e.Message;
                    }
                }
                if (left.Count == 0) left.Add("all cleared");
                ReplaceFile(marker, left);
            }
            catch (Exception e) { report = "could not clear the logs of earlier versions: " + e.Message; }
        }
        Log(report);
    }

    static bool IsLink(string path)
    {
        return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0;
    }

    // Deleting a link leaves what it leads to alone. If this is cut off, the file
    // is missing or whole, never half written.
    static void ReplaceFile(string path, List<string> lines)
    {
        string fresh = path + ".new";
        File.Delete(fresh);
        File.WriteAllLines(fresh, lines.ToArray());
        File.Delete(path);
        File.Move(fresh, path);
    }

    static void ShowError(string message)
    {
        Log("error: " + message);
        if (Env("ROO_NO_DIALOG") != null) return;
        // MB_OK | MB_ICONERROR | MB_SETFOREGROUND
        MessageBoxW(IntPtr.Zero, message, "Roo", 0x00000010 | 0x00010000);
    }
}
