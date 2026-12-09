// roo-ocr: on-device text recognition for Roo's media tools on macOS.
//
// Usage:
//   roo-ocr [--languages <bcp47,...>] [--fast] [--no-correction] <image> [<image> ...]
//
// Prints one JSON object per image on stdout, in the order given:
//   {"image": "<path>", "width": 1280, "height": 720,
//    "lines": [{"text": "...", "confidence": 0.98,
//               "box": {"x": 0.1, "y": 0.05, "width": 0.4, "height": 0.06}}]}
// Boxes are fractions of the image with the origin at the top left. An image
// that cannot be read gives {"image": "<path>", "error": "..."} and the others
// still run. The last line is {"done": true, "images": <n>, "engine": ...}.
// Usage errors print {"error": "...", "code": "usage"} and exit 1.
//
// Recognition is Apple's Vision framework (VNRecognizeTextRequest) and runs
// on this Mac; nothing is sent over the network, and the images are only read.
//
// Build: apps/server/native/macos/build.sh (swiftc -O), next to roo-transcribe.

import CoreGraphics
import Foundation
import ImageIO
import Vision

func emit(_ object: [String: Any]) {
  guard
    let data = try? JSONSerialization.data(
      withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
  else { return }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func fail(_ code: String, _ message: String) -> Never {
  emit(["error": message, "code": code])
  exit(1)
}

struct Arguments {
  var languages: [String] = []
  var fast = false
  var correction = true
  var images: [String] = []

  init(_ argv: [String]) {
    let rest = Array(argv.dropFirst())
    var index = 0
    while index < rest.count {
      let arg = rest[index]
      switch arg {
      case "--languages":
        index += 1
        if index < rest.count {
          languages = rest[index].split(separator: ",").map {
            $0.trimmingCharacters(in: .whitespaces)
          }.filter { !$0.isEmpty }
        }
      case "--fast": fast = true
      case "--no-correction": correction = false
      case "--":
        images.append(contentsOf: rest[(index + 1)...])
        index = rest.count
        continue
      default:
        if !arg.hasPrefix("--") { images.append(arg) }
      }
      index += 1
    }
  }
}

/// A short decimal: JSONSerialization prints a Double such as 0.091 as
/// 0.090999999999999998, which only bloats the output.
func decimal(_ value: Double, places: Int) -> NSDecimalNumber {
  NSDecimalNumber(string: String(format: "%.\(places)f", value))
}

func round4(_ value: CGFloat) -> NSDecimalNumber {
  decimal(Double(value), places: 4)
}

func recognize(path: String, args: Arguments) -> [String: Any] {
  let url = URL(fileURLWithPath: path)
  guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
  else {
    return ["image": path, "error": "Couldn't read the image."]
  }
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = args.fast ? .fast : .accurate
  request.usesLanguageCorrection = args.correction
  if !args.languages.isEmpty {
    request.recognitionLanguages = args.languages
  } else if #available(macOS 13.0, *) {
    request.automaticallyDetectsLanguage = true
  }
  let handler = VNImageRequestHandler(cgImage: image, options: [:])
  do {
    try handler.perform([request])
  } catch {
    return ["image": path, "error": "Text recognition failed: \(error.localizedDescription)"]
  }
  var lines: [[String: Any]] = []
  for observation in request.results ?? [] {
    guard let best = observation.topCandidates(1).first else { continue }
    let text = best.string.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty { continue }
    // Vision boxes are normalized with the origin at the bottom left.
    let box = observation.boundingBox
    lines.append([
      "text": text,
      "confidence": decimal(Double(best.confidence), places: 3),
      "box": [
        "x": round4(box.minX),
        "y": round4(1 - box.maxY),
        "width": round4(box.width),
        "height": round4(box.height),
      ],
    ])
  }
  return ["image": path, "width": image.width, "height": image.height, "lines": lines]
}

@main
struct RooOcr {
  static func main() {
    let args = Arguments(CommandLine.arguments)
    if args.images.isEmpty {
      fail(
        "usage",
        "usage: roo-ocr [--languages <tag,...>] [--fast] [--no-correction] <image> [<image> ...]")
    }
    for path in args.images {
      autoreleasepool { emit(recognize(path: path, args: args)) }
    }
    emit([
      "done": true, "images": args.images.count, "engine": "apple-vision",
      "level": args.fast ? "fast" : "accurate",
    ])
  }
}
