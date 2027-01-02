import XCTest
@testable import TestableVisionOCR

final class VisionOCRTests: XCTestCase {

    // MARK: - Input Validation Tests

    func testValidateInput_EmptyData_ReturnsInvalidInput() {
        let result = validateInput(Data())
        XCTAssertEqual(result, .invalidInput)
    }

    func testValidateInput_TooLargeData_ReturnsInvalidInput() {
        let largeData = Data(count: VisionOCRConstants.maxInputBytes + 1)
        let result = validateInput(largeData)
        XCTAssertEqual(result, .invalidInput)
    }

    func testValidateInput_ValidData_ReturnsNil() {
        let validData = Data(count: 1024)
        let result = validateInput(validData)
        XCTAssertNil(result)
    }

    func testValidateInput_ExactlyAtMaxBoundary_ReturnsNil() {
        let boundaryData = Data(count: VisionOCRConstants.maxInputBytes)
        let result = validateInput(boundaryData)
        XCTAssertNil(result)
    }

    func testValidateInput_OneByteOverMax_ReturnsInvalidInput() {
        let overBoundary = Data(count: VisionOCRConstants.maxInputBytes + 1)
        let result = validateInput(overBoundary)
        XCTAssertEqual(result, .invalidInput)
    }

    // MARK: - Observation Sorting Tests

    func testSortObservations_SingleElement_ReturnsSame() {
        let observations = [(midY: 0.5, minX: 0.1, minY: 0.49, text: "only")]
        let sorted = sortObservations(observations) { ($0.midY, $0.minX, $0.minY, $0.text) }
        XCTAssertEqual(sorted.count, 1)
        XCTAssertEqual(sorted[0].midY, 0.5)
    }

    func testSortObservations_DifferentRows_SortsTopToBottom() {
        // Rows are bucketed by midY / 0.012; higher Vision midY comes first (top to bottom).
        let observations = [
            (midY: 0.3, minX: 0.1, minY: 0.29, text: "bottom"),
            (midY: 0.8, minX: 0.1, minY: 0.79, text: "top"),
            (midY: 0.5, minX: 0.1, minY: 0.49, text: "middle")
        ]
        let sorted = sortObservations(observations) { ($0.midY, $0.minX, $0.minY, $0.text) }
        XCTAssertEqual(sorted[0].midY, 0.8)
        XCTAssertEqual(sorted[1].midY, 0.5)
        XCTAssertEqual(sorted[2].midY, 0.3)
    }

    func testSortObservations_SameRow_SortsLeftToRight() {
        // Lines in the same row bucket sort by minX (left to right).
        let observations = [
            (midY: 0.5, minX: 0.8, minY: 0.49, text: "right"),
            (midY: 0.5, minX: 0.1, minY: 0.49, text: "left"),
            (midY: 0.5, minX: 0.5, minY: 0.49, text: "center")
        ]
        let sorted = sortObservations(observations) { ($0.midY, $0.minX, $0.minY, $0.text) }
        XCTAssertEqual(sorted[0].minX, 0.1)
        XCTAssertEqual(sorted[1].minX, 0.5)
        XCTAssertEqual(sorted[2].minX, 0.8)
    }

    func testSortObservations_MixedVerticalAndHorizontal() {
        let observations = [
            (midY: 0.3, minX: 0.9, minY: 0.29, text: "bottom-right"),
            (midY: 0.8, minX: 0.5, minY: 0.79, text: "top-center"),
            (midY: 0.8, minX: 0.1, minY: 0.79, text: "top-left"),
            (midY: 0.3, minX: 0.1, minY: 0.29, text: "bottom-left"),
        ]
        let sorted = sortObservations(observations) { ($0.midY, $0.minX, $0.minY, $0.text) }
        // Top row first (midY=0.8), sorted left to right
        XCTAssertEqual(sorted[0].midY, 0.8)
        XCTAssertEqual(sorted[0].minX, 0.1)
        XCTAssertEqual(sorted[1].midY, 0.8)
        XCTAssertEqual(sorted[1].minX, 0.5)
        // Bottom row (midY=0.3), sorted left to right
        XCTAssertEqual(sorted[2].midY, 0.3)
        XCTAssertEqual(sorted[2].minX, 0.1)
        XCTAssertEqual(sorted[3].midY, 0.3)
        XCTAssertEqual(sorted[3].minX, 0.9)
    }

    func testSortObservations_EmptyArray_ReturnsEmpty() {
        let observations: [(midY: Double, minX: Double, minY: Double, text: String)] = []
        let sorted = sortObservations(observations) { ($0.midY, $0.minX, $0.minY, $0.text) }
        XCTAssertTrue(sorted.isEmpty)
    }

    func testSortObservations_NonTransitiveCycle_OrdersByRowBucketsInEveryPermutation() {
        // Under the old pairwise 0.012 tolerance comparator these three lines form
        // a cycle: A<B (same row, minX), B<C (same row, minX), C<A (|midY| > 0.012).
        // `sorted(by:)` requires a strict weak ordering, so that could interleave
        // columns or vary run-to-run. Row buckets make the result deterministic.
        let a = (midY: 0.500, minX: 0.1, minY: 0.49, text: "A")
        let b = (midY: 0.5065, minX: 0.5, minY: 0.49, text: "B")
        let c = (midY: 0.513, minX: 0.9, minY: 0.50, text: "C")
        let permutations = [
            [a, b, c], [a, c, b], [b, a, c],
            [b, c, a], [c, a, b], [c, b, a],
        ]
        for input in permutations {
            let sorted = sortObservations(input) { ($0.midY, $0.minX, $0.minY, $0.text) }
            XCTAssertEqual(sorted.map(\.text), ["C", "A", "B"], "input order \(input.map(\.text))")
        }
    }

    func testSortObservations_SameRowAndColumn_UsesDeterministicTiebreak() {
        let observations = [
            (midY: 0.5, minX: 0.2, minY: 0.40, text: "lower"),
            (midY: 0.5, minX: 0.2, minY: 0.49, text: "upper-b"),
            (midY: 0.5, minX: 0.2, minY: 0.49, text: "upper-a"),
            (midY: 0.5, minX: 0.1, minY: 0.40, text: "left"),
        ]
        let sorted = sortObservations(observations) { ($0.midY, $0.minX, $0.minY, $0.text) }
        // minX ascending, then higher minY first, then text ascending.
        XCTAssertEqual(sorted.map(\.text), ["left", "upper-a", "upper-b", "lower"])
    }

    func testVisionOCRLinePrecedes_IsStrictWeakOrdering() {
        let keys = [
            VisionOCRLineKey(row: 43, minX: 0.9, minY: 0.50, text: "C"),
            VisionOCRLineKey(row: 42, minX: 0.1, minY: 0.49, text: "A"),
            VisionOCRLineKey(row: 42, minX: 0.5, minY: 0.49, text: "B"),
            VisionOCRLineKey(row: 42, minX: 0.5, minY: 0.49, text: "B2"),
            VisionOCRLineKey(row: 42, minX: 0.5, minY: 0.45, text: "B"),
            VisionOCRLineKey(row: 0, minX: 0, minY: 0, text: ""),
        ]
        for a in keys {
            XCTAssertFalse(visionOCRLinePrecedes(a, a), "irreflexive: \(a)")
            for b in keys {
                if a != b {
                    XCTAssertNotEqual(
                        visionOCRLinePrecedes(a, b),
                        visionOCRLinePrecedes(b, a),
                        "antisymmetric: \(a) vs \(b)"
                    )
                }
                for c in keys where visionOCRLinePrecedes(a, b) && visionOCRLinePrecedes(b, c) {
                    XCTAssertTrue(visionOCRLinePrecedes(a, c), "transitive: \(a) < \(b) < \(c)")
                }
            }
        }
    }

    func testSortObservations_NonFiniteCoordinatesAreDeterministic() {
        let observations = [
            (midY: Double.nan, minX: Double.nan, minY: Double.nan, text: "nan"),
            (midY: 0.5, minX: 0.1, minY: 0.4, text: "finite"),
        ]
        let sorted = sortObservations(observations) { ($0.midY, $0.minX, $0.minY, $0.text) }
        XCTAssertEqual(sorted.map(\.text), ["finite", "nan"])
        XCTAssertEqual(sortableVisionCoordinate(.nan), 0)
        XCTAssertEqual(visionOCRRow(for: .nan), 0)
        XCTAssertEqual(visionOCRRow(for: .infinity), 0)
        XCTAssertEqual(visionOCRRow(for: 0.5), 42)
    }

    // MARK: - Join and Truncate Tests

    func testJoinAndTruncate_ShortText_NoTruncation() {
        let lines = ["Hello", "World"]
        let result = joinAndTruncate(lines)
        XCTAssertEqual(result.text, "Hello\nWorld")
        XCTAssertFalse(result.truncated)
    }

    func testJoinAndTruncate_EmptyArray_ReturnsEmpty() {
        let lines: [String] = []
        let result = joinAndTruncate(lines)
        XCTAssertEqual(result.text, "")
        XCTAssertFalse(result.truncated)
    }

    func testJoinAndTruncate_ExceedsMaxOutput_Truncates() {
        let longLine = String(repeating: "a", count: VisionOCRConstants.maxOutputCharacters + 100)
        let lines = [longLine]
        let result = joinAndTruncate(lines)
        XCTAssertEqual(result.text.count, VisionOCRConstants.maxOutputCharacters)
        XCTAssertTrue(result.truncated)
    }

    func testJoinAndTruncate_ExactlyAtBoundary_NoTruncation() {
        let line = String(repeating: "a", count: VisionOCRConstants.maxOutputCharacters)
        let lines = [line]
        let result = joinAndTruncate(lines)
        XCTAssertEqual(result.text.count, VisionOCRConstants.maxOutputCharacters)
        XCTAssertFalse(result.truncated)
    }

    func testJoinAndTruncate_MultipleLinesExceedBoundary_Truncates() {
        let lines = [
            String(repeating: "a", count: 40_000),
            String(repeating: "b", count: 40_000)
        ]
        let result = joinAndTruncate(lines)
        XCTAssertEqual(result.text.count, VisionOCRConstants.maxOutputCharacters)
        XCTAssertTrue(result.truncated)
    }

    // MARK: - Build Result Tests

    func testBuildSuccessResult_ValidText() {
        let result = buildSuccessResult(from: ["Hello", "World"])
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.engine, "macos-vision")
        XCTAssertEqual(result.text, "Hello\nWorld")
        XCTAssertEqual(result.truncated, false)
    }

    func testBuildSuccessResult_EmptyLines() {
        let result = buildSuccessResult(from: [])
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.text, "")
        XCTAssertEqual(result.truncated, false)
    }

    func testBuildErrorResult_InvalidInput() {
        let result = buildErrorResult(.invalidInput)
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.code, "invalid_input")
    }

    func testBuildErrorResult_DecodeFailed() {
        let result = buildErrorResult(.decodeFailed)
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.code, "decode_failed")
    }

    func testBuildErrorResult_RecognitionFailed() {
        let result = buildErrorResult(.recognitionFailed)
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.code, "recognition_failed")
    }

    func testBuildErrorResult_SerializationFailed() {
        let result = buildErrorResult(.serializationFailed)
        XCTAssertFalse(result.ok)
        XCTAssertEqual(result.code, "serialization_failed")
    }

    // MARK: - JSON Serialization Tests

    func testSerializeResult_SuccessResult() {
        let result = VisionOCRResult(ok: true, engine: "macos-vision", text: "Hello", truncated: false)
        let data = serializeResult(result)
        let json = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any]
        XCTAssertNotNil(json)
        XCTAssertEqual(json?["ok"] as? Bool, true)
        XCTAssertEqual(json?["engine"] as? String, "macos-vision")
        XCTAssertEqual(json?["text"] as? String, "Hello")
        XCTAssertEqual(json?["truncated"] as? Bool, false)
    }

    func testSerializeResult_ErrorResult() {
        let result = VisionOCRResult(ok: false, code: "invalid_input")
        let data = serializeResult(result)
        let json = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any]
        XCTAssertNotNil(json)
        XCTAssertEqual(json?["ok"] as? Bool, false)
        XCTAssertEqual(json?["code"] as? String, "invalid_input")
    }

    func testSerializeResult_FallbackOnFailure() {
        // This tests the fallback path - in practice, JSONSerialization rarely fails
        // with simple dictionaries, but we verify the fallback format exists
        let result = VisionOCRResult(ok: true)
        let data = serializeResult(result)
        XCTAssertFalse(data.isEmpty)
    }

    // MARK: - Result JSON Structure Tests

    func testVisionOCRResult_ToJSON_Success() {
        let result = VisionOCRResult(ok: true, engine: "macos-vision", text: "test", truncated: false)
        let json = result.toJSON()
        XCTAssertEqual(json["ok"] as? Bool, true)
        XCTAssertEqual(json["engine"] as? String, "macos-vision")
        XCTAssertEqual(json["text"] as? String, "test")
        XCTAssertEqual(json["truncated"] as? Bool, false)
        XCTAssertNil(json["code"])
    }

    func testVisionOCRResult_ToJSON_Error() {
        let result = VisionOCRResult(ok: false, code: "invalid_input")
        let json = result.toJSON()
        XCTAssertEqual(json["ok"] as? Bool, false)
        XCTAssertEqual(json["code"] as? String, "invalid_input")
        XCTAssertNil(json["engine"])
        XCTAssertNil(json["text"])
    }

    // MARK: - Parse Result Tests

    func testParseResult_ValidJSON() {
        let json = "{\"ok\":true,\"engine\":\"macos-vision\",\"text\":\"Hello\"}"
        let parsed = parseResult(json)
        XCTAssertNotNil(parsed)
        XCTAssertEqual(parsed?["ok"] as? Bool, true)
        XCTAssertEqual(parsed?["engine"] as? String, "macos-vision")
    }

    func testParseResult_InvalidJSON() {
        let json = "not valid json"
        let parsed = parseResult(json)
        XCTAssertNil(parsed)
    }

    func testParseResult_EmptyString() {
        let json = ""
        let parsed = parseResult(json)
        XCTAssertNil(parsed)
    }

    // MARK: - Constants Tests

    func testConstants_MaxInputBytes() {
        XCTAssertEqual(VisionOCRConstants.maxInputBytes, 8 * 1024 * 1024)
    }

    func testConstants_MaxOutputCharacters() {
        XCTAssertEqual(VisionOCRConstants.maxOutputCharacters, 64 * 1024)
    }
}
