// roo-transcribe: on-device speech-to-text for Roo's voice input on macOS.
//
// Usage:
//   roo-transcribe status     [--locale <bcp47>]
//   roo-transcribe prepare    [--locale <bcp47>]
//   roo-transcribe transcribe [--locale <bcp47>] [--engine auto|analyzer|sf] <audio-file>
//
// Every command prints JSON on stdout, one object per line. `prepare` prints
// {"event":"progress",...} lines while the language model downloads; the last
// line is always the result. Failures print {"error": "...", "code": "..."}
// and exit 1. Nothing is sent over the network by this program: SpeechAnalyzer
// runs on the device, and the SFSpeechRecognizer fallback is forced on-device.
//
// The audio file must be one AVFoundation reads (WAV, AIFF, CAF, M4A). Roo's
// extension converts its MediaRecorder WebM/Opus clip to 16 kHz mono WAV before
// upload, because AVFoundation has no WebM demuxer.
//
// Engines:
//   analyzer  SpeechAnalyzer + SpeechTranscriber (macOS 26+). Language models
//             are system assets fetched through AssetInventory.
//   sf        SFSpeechRecognizer with requiresOnDeviceRecognition. Needs the
//             Speech Recognition (TCC) grant, which is attributed to the
//             responsible app (Roo.app), so that app's Info.plist must carry
//             NSSpeechRecognitionUsageDescription.
//
// Build: apps/server/native/macos/build.sh (swiftc -O).

import AVFoundation
import Foundation
import Speech

// MARK: - Output

func emit(_ object: [String: Any]) {
  guard
    let data = try? JSONSerialization.data(
      withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
  else { return }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func fail(_ code: String, _ message: String, extra: [String: Any] = [:]) -> Never {
  var object: [String: Any] = ["error": message, "code": code]
  for (key, value) in extra { object[key] = value }
  emit(object)
  exit(1)
}

// MARK: - Arguments

struct Arguments {
  var command = ""
  var locale: String?
  var engine = "auto"
  var file: String?

  init(_ argv: [String]) {
    var rest = Array(argv.dropFirst())
    if let first = rest.first, !first.hasPrefix("-") {
      command = first
      rest.removeFirst()
    }
    var index = 0
    while index < rest.count {
      let arg = rest[index]
      switch arg {
      case "--locale":
        index += 1
        if index < rest.count { locale = rest[index] }
      case "--engine":
        index += 1
        if index < rest.count { engine = rest[index] }
      default:
        if !arg.hasPrefix("-") { file = arg }
      }
      index += 1
    }
  }
}

/// The locale the caller asked for, or the user's current one. An empty or
/// malformed tag falls back to the current locale rather than guessing.
func requestedLocale(_ tag: String?) -> Locale {
  let trimmed = tag?.trimmingCharacters(in: .whitespaces) ?? ""
  if trimmed.isEmpty { return Locale.current }
  return Locale(identifier: trimmed.replacingOccurrences(of: "_", with: "-"))
}

func bcp47(_ locale: Locale) -> String {
  locale.identifier(.bcp47)
}

// MARK: - Authorization (SFSpeechRecognizer only)

func authorizationName(_ status: SFSpeechRecognizerAuthorizationStatus) -> String {
  switch status {
  case .authorized: return "authorized"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .notDetermined: return "not-determined"
  @unknown default: return "unknown"
  }
}

// MARK: - SpeechAnalyzer engine (macOS 26+)

@available(macOS 26, *)
func analyzerStatusName(_ status: AssetInventory.Status) -> String {
  switch status {
  case .installed: return "installed"
  case .supported: return "not-installed"
  case .downloading: return "downloading"
  case .unsupported: return "unsupported"
  @unknown default: return "unknown"
  }
}

@available(macOS 26, *)
struct AnalyzerTarget {
  let locale: Locale
  let transcriber: SpeechTranscriber
}

/// The SpeechTranscriber for the closest supported locale, or nil when the
/// language has no on-device model at all.
@available(macOS 26, *)
func analyzerTarget(for requested: Locale) async -> AnalyzerTarget? {
  guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: requested) else {
    return nil
  }
  return AnalyzerTarget(
    locale: locale, transcriber: SpeechTranscriber(locale: locale, preset: .transcription))
}

@available(macOS 26, *)
func analyzerStatus(requested: Locale) async -> [String: Any] {
  let installed = await SpeechTranscriber.installedLocales.map(bcp47).sorted()
  var result: [String: Any] = [
    "engine": "speech-analyzer",
    "available": SpeechTranscriber.isAvailable,
    "installedLocales": installed,
    "requestedLocale": bcp47(requested),
    // SpeechAnalyzer does not consult the Speech Recognition grant; reported
    // for the record so the UI can show it.
    "authorization": authorizationName(SFSpeechRecognizer.authorizationStatus()),
    "authorizationRequired": false,
  ]
  guard SpeechTranscriber.isAvailable else {
    result["modelStatus"] = "unsupported"
    return result
  }
  guard let target = await analyzerTarget(for: requested) else {
    result["modelStatus"] = "unsupported"
    return result
  }
  result["locale"] = bcp47(target.locale)
  result["modelStatus"] = analyzerStatusName(
    await AssetInventory.status(forModules: [target.transcriber]))
  return result
}

@available(macOS 26, *)
func analyzerPrepare(requested: Locale) async {
  guard SpeechTranscriber.isAvailable else {
    fail("unavailable", "On-device transcription isn't available on this Mac.")
  }
  guard let target = await analyzerTarget(for: requested) else {
    fail(
      "locale_unsupported",
      "This Mac has no on-device speech model for \(bcp47(requested)).",
      extra: ["requestedLocale": bcp47(requested)])
  }
  let modules: [any SpeechModule] = [target.transcriber]
  do {
    if let request = try await AssetInventory.assetInstallationRequest(supporting: modules) {
      emit(["event": "progress", "fraction": 0.0, "locale": bcp47(target.locale)])
      let progress = request.progress
      let observer = progress.observe(\.fractionCompleted) { progress, _ in
        emit([
          "event": "progress", "fraction": progress.fractionCompleted,
          "locale": bcp47(target.locale),
        ])
      }
      try await request.downloadAndInstall()
      observer.invalidate()
    }
  } catch {
    fail(
      "download_failed",
      "Couldn't download the speech model for \(bcp47(target.locale)): \(error.localizedDescription)",
      extra: ["locale": bcp47(target.locale)])
  }
  let status = await AssetInventory.status(forModules: modules)
  emit([
    "event": "done", "engine": "speech-analyzer", "locale": bcp47(target.locale),
    "modelStatus": analyzerStatusName(status),
  ])
}

@available(macOS 26, *)
func analyzerTranscribe(file: AVAudioFile, requested: Locale) async {
  guard SpeechTranscriber.isAvailable else {
    fail("unavailable", "On-device transcription isn't available on this Mac.")
  }
  guard let target = await analyzerTarget(for: requested) else {
    fail(
      "locale_unsupported",
      "This Mac has no on-device speech model for \(bcp47(requested)).",
      extra: ["requestedLocale": bcp47(requested)])
  }
  let modules: [any SpeechModule] = [target.transcriber]
  let status = await AssetInventory.status(forModules: modules)
  if status != .installed {
    fail(
      "model_not_installed",
      "The on-device speech model for \(bcp47(target.locale)) isn't downloaded yet.",
      extra: ["locale": bcp47(target.locale), "modelStatus": analyzerStatusName(status)])
  }

  let transcriber = target.transcriber
  let collector = Task { () throws -> String in
    var text = ""
    for try await result in transcriber.results where result.isFinal {
      text += String(result.text.characters)
    }
    return text
  }
  do {
    let analyzer = SpeechAnalyzer(modules: modules)
    if let end = try await analyzer.analyzeSequence(from: file) {
      try await analyzer.finalizeAndFinish(through: end)
    } else {
      await analyzer.cancelAndFinishNow()
    }
    let text = try await collector.value.trimmingCharacters(in: .whitespacesAndNewlines)
    emit(["text": text, "locale": bcp47(target.locale), "engine": "speech-analyzer"])
  } catch {
    collector.cancel()
    fail("transcription_failed", "On-device transcription failed: \(error.localizedDescription)")
  }
}

// MARK: - SFSpeechRecognizer engine (fallback)

func sfStatus(requested: Locale) -> [String: Any] {
  let recognizer = SFSpeechRecognizer(locale: requested)
  let installed = SFSpeechRecognizer.supportedLocales()
    .filter { SFSpeechRecognizer(locale: $0)?.supportsOnDeviceRecognition == true }
    .map(bcp47).sorted()
  let onDevice = recognizer?.supportsOnDeviceRecognition == true
  return [
    "engine": "sf-speech",
    "available": recognizer != nil,
    "installedLocales": installed,
    "requestedLocale": bcp47(requested),
    "locale": recognizer.map { bcp47($0.locale) } ?? NSNull(),
    // SFSpeechRecognizer has no download API; macOS fetches dictation models
    // itself (System Settings → Keyboard → Dictation).
    "modelStatus": recognizer == nil ? "unsupported" : (onDevice ? "installed" : "not-installed"),
    "authorization": authorizationName(SFSpeechRecognizer.authorizationStatus()),
    "authorizationRequired": true,
  ]
}

func sfRequestAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
  let current = SFSpeechRecognizer.authorizationStatus()
  if current != .notDetermined { return current }
  return await withCheckedContinuation { continuation in
    SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
  }
}

func sfTranscribe(url: URL, requested: Locale) async {
  guard let recognizer = SFSpeechRecognizer(locale: requested) else {
    fail("locale_unsupported", "Speech recognition doesn't support \(bcp47(requested)).")
  }
  guard recognizer.supportsOnDeviceRecognition else {
    fail(
      "model_not_installed",
      "The on-device dictation model for \(bcp47(requested)) isn't installed. Turn on Dictation for this language in System Settings → Keyboard.",
      extra: ["locale": bcp47(recognizer.locale)])
  }
  let status = await sfRequestAuthorization()
  guard status == .authorized else {
    fail(
      "permission_denied",
      "Speech Recognition permission is \(authorizationName(status)). Allow Roo in System Settings → Privacy & Security → Speech Recognition.",
      extra: ["authorization": authorizationName(status)])
  }
  let request = SFSpeechURLRecognitionRequest(url: url)
  request.requiresOnDeviceRecognition = true
  request.shouldReportPartialResults = false
  let text: String = await withCheckedContinuation { continuation in
    var resumed = false
    recognizer.recognitionTask(with: request) { result, error in
      if resumed { return }
      if let error {
        resumed = true
        fail("transcription_failed", "On-device recognition failed: \(error.localizedDescription)")
      }
      if let result, result.isFinal {
        resumed = true
        continuation.resume(returning: result.bestTranscription.formattedString)
      }
    }
  }
  emit([
    "text": text, "locale": bcp47(recognizer.locale), "engine": "sf-speech",
    "authorization": authorizationName(status),
  ])
}

// MARK: - Main

func useAnalyzer(_ engine: String) -> Bool {
  if engine == "sf" { return false }
  if #available(macOS 26, *) { return SpeechTranscriber.isAvailable }
  if engine == "analyzer" {
    fail("unavailable", "SpeechAnalyzer needs macOS 26 or later.")
  }
  return false
}

@main
struct RooTranscribe {
  static func main() async {
    let args = Arguments(CommandLine.arguments)
    let locale = requestedLocale(args.locale)
    let osVersion = ProcessInfo.processInfo.operatingSystemVersionString

    switch args.command {
    case "status":
      var result: [String: Any]
      if #available(macOS 26, *), useAnalyzer(args.engine) {
        result = await analyzerStatus(requested: locale)
      } else {
        result = sfStatus(requested: locale)
      }
      result["os"] = osVersion
      emit(result)

    case "prepare":
      if #available(macOS 26, *), useAnalyzer(args.engine) {
        await analyzerPrepare(requested: locale)
      } else {
        // No download API for SFSpeechRecognizer; asking for the grant is the
        // one thing preparation can do.
        let status = await sfRequestAuthorization()
        var result = sfStatus(requested: locale)
        result["event"] = "done"
        result["authorization"] = authorizationName(status)
        emit(result)
      }

    case "transcribe":
      guard let path = args.file else {
        fail("usage", "transcribe needs an audio file path.")
      }
      let url = URL(fileURLWithPath: path)
      if #available(macOS 26, *), useAnalyzer(args.engine) {
        let file: AVAudioFile
        do {
          file = try AVAudioFile(forReading: url)
        } catch {
          fail("bad_audio", "Couldn't read the recording: \(error.localizedDescription)")
        }
        await analyzerTranscribe(file: file, requested: locale)
      } else {
        await sfTranscribe(url: url, requested: locale)
      }

    default:
      fail(
        "usage",
        "usage: roo-transcribe status|prepare|transcribe [--locale <tag>] [--engine auto|analyzer|sf] [file]"
      )
    }
  }
}
