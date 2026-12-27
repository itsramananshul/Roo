// roo-transcribe: on-device speech-to-text for Roo's voice input on macOS.
//
// Usage:
//   roo-transcribe status     [--locale <bcp47>]
//   roo-transcribe prepare    [--locale <bcp47>]
//   roo-transcribe transcribe [--locale <bcp47>] [--engine auto|analyzer|sf] [--words] <audio-file>
//   roo-transcribe convert    --format wav|m4a [--from <s>] [--to <s>] [--rate <hz>]
//                             [--channels 1|2] <input-file> <output-file>
//   roo-transcribe translate  --to <bcp47> [--from <bcp47>] <json-file>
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
// `--words` adds {"words": [{"text", "start", "end", "confidence"}]} to the
// result: when each word was said, in seconds from the start of the file.
//
// `convert` decodes any file AVFoundation reads (WAV, AIFF, CAF, M4A, MP3,
// AAC, and the audio of MP4/MOV) and writes 16-bit PCM WAV (resampled to
// --rate, default 16000, and --channels, default 1) or AAC in M4A, optionally
// only [--from, --to) seconds of it. The result is {"path", "format",
// "duration", "sampleRate", "channels", "bytes"}.
//
// `translate` reads {"texts": ["...", ...]} from <json-file> and prints
// {"texts": [...translated...], "source", "target", "engine"} with Apple's
// on-device Translation framework (macOS 26+). It only uses language pairs
// already downloaded on this Mac (System Settings → General → Language &
// Region → Translation Languages); a missing pair fails with code
// "not_installed" rather than downloading anything. Without --from, the
// source language is detected from the text.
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
import NaturalLanguage
import Speech
import Translation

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
  var files: [String] = []
  var words = false
  var format = "wav"
  var from: Double?
  var to: Double?
  var rate: Double?
  var channels: Int?
  var source: String?
  var target: String?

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
      case "--words":
        words = true
      case "--format":
        index += 1
        if index < rest.count { format = rest[index] }
      case "--from":
        index += 1
        if index < rest.count {
          // convert --from is a time; translate --from a language.
          if let seconds = Double(rest[index]) { from = seconds } else { source = rest[index] }
        }
      case "--to":
        index += 1
        if index < rest.count {
          if let seconds = Double(rest[index]) { to = seconds } else { target = rest[index] }
        }
      case "--rate":
        index += 1
        if index < rest.count { rate = Double(rest[index]) }
      case "--channels":
        index += 1
        if index < rest.count { channels = Int(rest[index]) }
      default:
        if !arg.hasPrefix("-") {
          if file == nil { file = arg }
          files.append(arg)
        }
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
/// language has no on-device model at all. `words` asks it to attach the audio
/// time range (and confidence) of every recognized piece of text.
@available(macOS 26, *)
func analyzerTarget(for requested: Locale, words: Bool = false) async -> AnalyzerTarget? {
  guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: requested) else {
    return nil
  }
  let transcriber =
    words
    ? SpeechTranscriber(
      locale: locale, transcriptionOptions: [], reportingOptions: [],
      attributeOptions: [.audioTimeRange, .transcriptionConfidence])
    : SpeechTranscriber(locale: locale, preset: .transcription)
  return AnalyzerTarget(locale: locale, transcriber: transcriber)
}

// MARK: - Word timings

/// A JSON number with a few decimals; JSONSerialization prints 0.1 as
/// 0.10000000000000001.
func decimal(_ value: Double, places: Int = 3) -> NSDecimalNumber {
  NSDecimalNumber(string: String(format: "%.\(places)f", value.isFinite ? value : 0))
}

struct WordTiming {
  var text: String
  var start: Double
  var end: Double
  var confidence: Double?

  var json: [String: Any] {
    var object: [String: Any] = [
      "text": text, "start": decimal(start), "end": decimal(max(end, start)),
    ]
    if let confidence { object["confidence"] = decimal(confidence, places: 2) }
    return object
  }
}

/// Appends a recognized piece to `words`: a piece that starts with a space
/// begins a new word; one that does not (punctuation, the rest of a split
/// word) extends the word before it.
func appendPiece(
  _ piece: String, start: Double, end: Double, confidence: Double?,
  to words: inout [WordTiming], joinable: Bool
) {
  let text = piece.trimmingCharacters(in: .whitespacesAndNewlines)
  if text.isEmpty { return }
  let startsWord = piece.first?.isWhitespace ?? true
  if joinable, !startsWord, var last = words.popLast() {
    last.text += text
    last.end = max(last.end, end)
    if let confidence { last.confidence = min(last.confidence ?? confidence, confidence) }
    words.append(last)
    return
  }
  words.append(WordTiming(text: text, start: start, end: end, confidence: confidence))
}

@available(macOS 26, *)
func analyzerWords(_ text: AttributedString, into words: inout [WordTiming]) {
  var first = true
  for run in text.runs {
    guard let range = run.audioTimeRange else { continue }
    let piece = String(text[run.range].characters)
    appendPiece(
      piece, start: range.start.seconds, end: range.end.seconds,
      confidence: run.transcriptionConfidence.map { Double($0) }, to: &words,
      joinable: !first)
    first = false
  }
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
func analyzerTranscribe(file: AVAudioFile, requested: Locale, words wantWords: Bool) async {
  guard SpeechTranscriber.isAvailable else {
    fail("unavailable", "On-device transcription isn't available on this Mac.")
  }
  guard let target = await analyzerTarget(for: requested, words: wantWords) else {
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
  let collector = Task { () throws -> (String, [WordTiming]) in
    var text = ""
    var words: [WordTiming] = []
    for try await result in transcriber.results where result.isFinal {
      text += String(result.text.characters)
      if wantWords { analyzerWords(result.text, into: &words) }
    }
    return (text, words)
  }
  do {
    let analyzer = SpeechAnalyzer(modules: modules)
    if let end = try await analyzer.analyzeSequence(from: file) {
      try await analyzer.finalizeAndFinish(through: end)
    } else {
      await analyzer.cancelAndFinishNow()
    }
    let (raw, words) = try await collector.value
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    var result: [String: Any] = [
      "text": text, "locale": bcp47(target.locale), "engine": "speech-analyzer",
    ]
    if wantWords { result["words"] = words.map(\.json) }
    emit(result)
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

/// Adds a finished utterance. After a trailing pause the final result repeats
/// the last utterance, and it may hold the whole transcript: a result replaces
/// everything collected from its own start onwards, so no text is doubled.
func addUtterance(_ utterance: SFTranscription, to spoken: inout [SFTranscription]) {
  guard let start = utterance.segments.first?.timestamp else { return }
  spoken.removeAll { ($0.segments.first?.timestamp ?? 0) >= start - 0.01 }
  spoken.append(utterance)
}

/// The recognizer's "No speech detected".
func isNoSpeechError(_ error: Error) -> Bool {
  let error = error as NSError
  return error.domain == "kAFAssistantErrorDomain" && error.code == 1110
}

func sfTranscribe(url: URL, requested: Locale, words wantWords: Bool) async {
  guard let recognizer = SFSpeechRecognizer(locale: requested) else {
    fail("locale_unsupported", "Speech recognition doesn't support \(bcp47(requested)).")
  }
  guard recognizer.supportsOnDeviceRecognition else {
    fail(
      "model_not_installed",
      "The on-device dictation model for \(bcp47(requested)) isn't installed. Turn on Dictation for this language in System Settings → Keyboard.",
      extra: ["engine": "sf-speech", "locale": bcp47(recognizer.locale)])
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
  let parts: [SFTranscription] = await withCheckedContinuation { continuation in
    var resumed = false
    var spoken: [SFTranscription] = []
    recognizer.recognitionTask(with: request) { result, error in
      if resumed { return }
      if let error {
        resumed = true
        // No words in the clip (or the rest of it): what was said before
        // still counts, and a clip with no speech at all is empty text.
        if isNoSpeechError(error) {
          continuation.resume(returning: spoken)
          return
        }
        fail("transcription_failed", "On-device recognition failed: \(error.localizedDescription)")
      }
      guard let result else { return }
      // The recognizer starts a new transcription after every pause and marks
      // each finished one with metadata; only the last is `isFinal`.
      if result.isFinal || result.speechRecognitionMetadata != nil {
        addUtterance(result.bestTranscription, to: &spoken)
      }
      if result.isFinal {
        resumed = true
        continuation.resume(returning: spoken)
      }
    }
  }
  let language = recognizer.locale.language.languageCode?.identifier ?? ""
  let separator = ["zh", "yue", "ja", "th"].contains(language) ? "" : " "
  var result: [String: Any] = [
    "text": parts.map(\.formattedString).joined(separator: separator),
    "locale": bcp47(recognizer.locale),
    "engine": "sf-speech", "authorization": authorizationName(status),
  ]
  if wantWords {
    // Each segment is a word with its own timestamp and duration.
    var words: [WordTiming] = []
    for segment in parts.flatMap(\.segments) {
      appendPiece(
        " " + segment.substring, start: segment.timestamp,
        end: segment.timestamp + segment.duration,
        confidence: segment.confidence > 0 ? Double(segment.confidence) : nil, to: &words,
        joinable: false)
    }
    result["words"] = words.map(\.json)
  }
  emit(result)
}

// MARK: - Convert (decode to WAV, encode to M4A)

func pcmSettings(rate: Double, channels: Int) -> [String: Any] {
  [
    AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate,
    AVNumberOfChannelsKey: channels, AVLinearPCMBitDepthKey: 16,
    AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
    AVLinearPCMIsNonInterleaved: false,
  ]
}

/// RIFF/WAVE header for 16-bit PCM.
func wavHeader(dataBytes: Int, rate: Int, channels: Int) -> Data {
  var data = Data()
  func ascii(_ text: String) { data.append(text.data(using: .ascii)!) }
  func u32(_ value: Int) { withUnsafeBytes(of: UInt32(value).littleEndian) { data.append(contentsOf: $0) } }
  func u16(_ value: Int) { withUnsafeBytes(of: UInt16(value).littleEndian) { data.append(contentsOf: $0) } }
  ascii("RIFF"); u32(36 + dataBytes); ascii("WAVE")
  ascii("fmt "); u32(16); u16(1); u16(channels); u32(rate)
  u32(rate * channels * 2); u16(channels * 2); u16(16)
  ascii("data"); u32(dataBytes)
  return data
}

func convertAudio(args: Arguments) async {
  guard args.files.count >= 2 else {
    fail("usage", "convert needs an input and an output file.")
  }
  let input = URL(fileURLWithPath: args.files[0])
  let output = URL(fileURLWithPath: args.files[1])
  let format = args.format.lowercased()
  guard format == "wav" || format == "m4a" else {
    fail("usage", "convert --format must be wav or m4a.")
  }
  let asset = AVURLAsset(url: input)
  let track: AVAssetTrack
  let fileSeconds: Double
  var sourceChannels = 1
  do {
    guard let first = try await asset.loadTracks(withMediaType: .audio).first else {
      fail("no_audio", "The file has no audio track.")
    }
    track = first
    fileSeconds = try await asset.load(.duration).seconds
    if let description = try await track.load(.formatDescriptions).first,
      let basic = CMAudioFormatDescriptionGetStreamBasicDescription(description)
    {
      sourceChannels = max(1, Int(basic.pointee.mChannelsPerFrame))
    }
  } catch {
    fail("bad_audio", "Couldn't read the audio: \(error.localizedDescription)")
  }
  let from = max(0, args.from ?? 0)
  let to = min(args.to ?? fileSeconds, fileSeconds.isFinite ? fileSeconds : (args.to ?? 0))
  if fileSeconds.isFinite, from >= fileSeconds {
    fail("bad_range", "--from is past the end of the audio (\(decimal(fileSeconds)) s).")
  }
  let channels = min(2, max(1, args.channels ?? (format == "wav" ? 1 : sourceChannels)))
  // AAC wants a standard rate; speech WAV defaults to 16 kHz.
  let rate = format == "m4a" ? 44_100 : max(8_000, min(96_000, args.rate ?? 16_000))

  let reader: AVAssetReader
  do { reader = try AVAssetReader(asset: asset) } catch {
    fail("bad_audio", "Couldn't read the audio: \(error.localizedDescription)")
  }
  if from > 0 || args.to != nil {
    reader.timeRange = CMTimeRange(
      start: CMTime(seconds: from, preferredTimescale: 600),
      end: CMTime(seconds: max(from, to), preferredTimescale: 600))
  }
  let readerOutput = AVAssetReaderTrackOutput(
    track: track, outputSettings: pcmSettings(rate: rate, channels: channels))
  readerOutput.alwaysCopiesSampleData = false
  reader.add(readerOutput)
  guard reader.startReading() else {
    fail("bad_audio", "Couldn't decode the audio: \(reader.error?.localizedDescription ?? "unknown error")")
  }
  try? FileManager.default.removeItem(at: output)

  var frames = 0
  if format == "wav" {
    guard FileManager.default.createFile(atPath: output.path, contents: nil),
      let handle = try? FileHandle(forWritingTo: output)
    else {
      fail("write_failed", "Couldn't create \(output.path).")
    }
    handle.write(wavHeader(dataBytes: 0, rate: Int(rate), channels: channels))
    var bytes = 0
    while let buffer = readerOutput.copyNextSampleBuffer() {
      if let block = CMSampleBufferGetDataBuffer(buffer) {
        let length = CMBlockBufferGetDataLength(block)
        var chunk = Data(count: length)
        chunk.withUnsafeMutableBytes { raw in
          _ = CMBlockBufferCopyDataBytes(
            block, atOffset: 0, dataLength: length, destination: raw.baseAddress!)
        }
        handle.write(chunk)
        bytes += length
      }
      CMSampleBufferInvalidate(buffer)
    }
    try? handle.seek(toOffset: 0)
    handle.write(wavHeader(dataBytes: bytes, rate: Int(rate), channels: channels))
    try? handle.close()
    frames = bytes / (2 * channels)
  } else {
    let writer: AVAssetWriter
    do { writer = try AVAssetWriter(outputURL: output, fileType: .m4a) } catch {
      fail("write_failed", "Couldn't create \(output.path): \(error.localizedDescription)")
    }
    let writerInput = AVAssetWriterInput(
      mediaType: .audio,
      outputSettings: [
        AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: rate,
        AVNumberOfChannelsKey: channels, AVEncoderBitRateKey: channels == 1 ? 96_000 : 160_000,
      ])
    writerInput.expectsMediaDataInRealTime = false
    writer.add(writerInput)
    writer.startWriting()
    var started = false
    while let buffer = readerOutput.copyNextSampleBuffer() {
      if !started {
        writer.startSession(atSourceTime: CMSampleBufferGetPresentationTimeStamp(buffer))
        started = true
      }
      while !writerInput.isReadyForMoreMediaData { usleep(2_000) }
      frames += CMSampleBufferGetNumSamples(buffer)
      if !writerInput.append(buffer) {
        fail(
          "write_failed",
          "Couldn't encode the audio: \(writer.error?.localizedDescription ?? "unknown error")")
      }
    }
    if !started { writer.startSession(atSourceTime: .zero) }
    writerInput.markAsFinished()
    await writer.finishWriting()
    if writer.status != .completed {
      fail(
        "write_failed",
        "Couldn't finish the M4A file: \(writer.error?.localizedDescription ?? "unknown error")")
    }
  }
  if reader.status == .failed {
    fail("bad_audio", "Decoding stopped: \(reader.error?.localizedDescription ?? "unknown error")")
  }
  let size = (try? FileManager.default.attributesOfItem(atPath: output.path))?[.size] as? Int
  emit([
    "path": output.path, "format": format, "duration": decimal(Double(frames) / rate),
    "sampleRate": Int(rate), "channels": channels, "bytes": size ?? 0,
    "sourceDuration": decimal(fileSeconds),
  ])
}

// MARK: - Translate (Apple Translation, installed languages only)

@available(macOS 26, *)
func translateTexts(args: Arguments) async {
  guard let path = args.file, let targetTag = args.target, !targetTag.isEmpty else {
    fail("usage", "translate needs --to <language> and a JSON file with {\"texts\": [...]}.")
  }
  guard let data = FileManager.default.contents(atPath: path),
    let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
    let texts = object["texts"] as? [String]
  else {
    fail("usage", "The input file must hold {\"texts\": [\"...\"]}.")
  }
  let target = Locale.Language(identifier: targetTag)
  var sourceTag = args.source
  if sourceTag == nil {
    let recognizer = NLLanguageRecognizer()
    recognizer.processString(texts.joined(separator: "\n"))
    sourceTag = recognizer.dominantLanguage?.rawValue
  }
  guard let sourceTag else {
    fail("unknown_language", "Couldn't tell which language the text is in; pass --from.")
  }
  let source = Locale.Language(identifier: sourceTag)
  let base: [String: Any] = [
    "source": sourceTag, "target": targetTag, "engine": "apple-translation",
  ]
  if source.languageCode == target.languageCode {
    emit(base.merging(["texts": texts, "unchanged": true] as [String: Any]) { $1 })
    return
  }
  let status = await LanguageAvailability().status(from: source, to: target)
  switch status {
  case .unsupported:
    fail("unsupported", "On-device translation from \(sourceTag) to \(targetTag) isn't supported.")
  case .supported:
    fail(
      "not_installed",
      "The on-device translation languages \(sourceTag) → \(targetTag) aren't downloaded on this Mac (System Settings → General → Language & Region → Translation Languages).")
  case .installed:
    break
  @unknown default:
    break
  }
  let session = TranslationSession(installedSource: source, target: target)
  var out = texts
  do {
    let requests = texts.enumerated().map {
      TranslationSession.Request(sourceText: $0.element, clientIdentifier: String($0.offset))
    }
    for try await response in session.translate(batch: requests) {
      if let id = response.clientIdentifier, let index = Int(id), index < out.count {
        out[index] = response.targetText
      }
    }
  } catch {
    fail("translation_failed", "On-device translation failed: \(error.localizedDescription)")
  }
  emit(base.merging(["texts": out] as [String: Any]) { $1 })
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
        await analyzerTranscribe(file: file, requested: locale, words: args.words)
      } else {
        await sfTranscribe(url: url, requested: locale, words: args.words)
      }

    case "convert":
      await convertAudio(args: args)

    case "translate":
      if #available(macOS 26, *) {
        await translateTexts(args: args)
      } else {
        fail("unavailable", "On-device translation from the command line needs macOS 26 or later.")
      }

    default:
      fail(
        "usage",
        "usage: roo-transcribe status|prepare|transcribe|convert|translate [--locale <tag>] [--engine auto|analyzer|sf] [--words] [file]"
      )
    }
  }
}
