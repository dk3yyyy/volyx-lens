import AppKit
import Darwin
import Foundation
import Vision

private let maxInputBytes = 8 * 1024 * 1024
private let maxOutputCharacters = 64 * 1024
private let rowTolerance: CGFloat = 0.012

// Recognition lines are ordered by discrete row buckets, then left to right,
// then by deterministic tiebreakers. The previous pairwise tolerance
// comparator was not transitive near the 0.012 threshold (A<B, B<C, C<A), so
// `sorted(by:)` could interleave dense multi-column lines or vary run-to-run.
private struct OCRLine {
    let row: Int
    let minX: CGFloat
    let minY: CGFloat
    let text: String
}

private func ocrRow(for midY: CGFloat) -> Int {
    guard midY.isFinite else { return 0 }
    let bucket = (midY / rowTolerance).rounded()
    return Int(max(-1_000_000, min(1_000_000, bucket)))
}

private func sortableCoordinate(_ value: CGFloat) -> CGFloat {
    value.isFinite ? value : 0
}

// Lexicographic total order: row top-to-bottom (higher Vision midY first),
// column left-to-right, then higher minY, then text. Every pair is comparable
// and equal keys compare false in both directions, so this is a strict weak
// ordering as `sorted(by:)` requires.
private func ocrLinePrecedes(_ left: OCRLine, _ right: OCRLine) -> Bool {
    if left.row != right.row { return left.row > right.row }
    if left.minX != right.minX { return left.minX < right.minX }
    if left.minY != right.minY { return left.minY > right.minY }
    return left.text < right.text
}

private func finish(_ payload: [String: Any], code: Int32 = 0) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: payload, options: [])) ?? Data("{\"ok\":false,\"code\":\"serialization_failed\"}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    Darwin.exit(code)
}

if CommandLine.arguments.contains("--self-test") {
    finish(["ok": true, "engine": "macos-vision", "version": 1])
}

let input = FileHandle.standardInput.readDataToEndOfFile()
if input.isEmpty || input.count > maxInputBytes {
    finish(["ok": false, "code": "invalid_input"], code: 2)
}

guard let image = NSImage(data: input) else {
    finish(["ok": false, "code": "decode_failed"], code: 3)
}

var proposedRect = NSRect(origin: .zero, size: image.size)
guard let cgImage = image.cgImage(forProposedRect: &proposedRect, context: nil, hints: nil) else {
    finish(["ok": false, "code": "decode_failed"], code: 3)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
request.minimumTextHeight = 0.006

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
    try handler.perform([request])
} catch {
    finish(["ok": false, "code": "recognition_failed"], code: 4)
}

let lines = (request.results ?? [])
    .compactMap { observation -> OCRLine? in
        guard let text = observation.topCandidates(1).first?.string else { return nil }
        let box = observation.boundingBox
        return OCRLine(
            row: ocrRow(for: box.midY),
            minX: sortableCoordinate(box.minX),
            minY: sortableCoordinate(box.minY),
            text: text
        )
    }
    .sorted(by: ocrLinePrecedes)
    .map(\.text)
let joined = lines.joined(separator: "\n")
let bounded = String(joined.prefix(maxOutputCharacters))
finish(["ok": true, "engine": "macos-vision", "text": bounded, "truncated": joined.count > bounded.count])
