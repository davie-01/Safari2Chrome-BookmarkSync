import XCTest
@testable import AgentCore

final class CloudChannelTests: XCTestCase {
    func testFragmentationAndMultipleFrames() throws {
        var decoder = CloudChannel.Decoder()
        XCTAssertTrue(try decoder.append(Data("{\"type\":\"rea".utf8)).isEmpty)
        let lines = "dy\",\"rev\":9}\n{\"type\":\"change\",\"rev\":10}\n"
        let frames = try decoder.append(Data(lines.utf8))
        XCTAssertEqual(frames.map(\.rev), [9, 10])
        XCTAssertEqual(frames.map(\.type), ["ready", "change"])
    }

    func testInvalidAndUnboundedFramesFailClosed() throws {
        for data in ["{}\n", "{\"type\":\"change\",\"rev\":0}\n",
                     "{\"type\":\"ping\",\"rev\":1}\n", String(repeating: "x", count: 257)] {
            var decoder = CloudChannel.Decoder()
            XCTAssertThrowsError(try decoder.append(Data(data.utf8)))
        }
    }

    func testAccessRequiresActiveProfileAndPinnedOrigin() throws {
        let valid: [String: Any] = ["origin": CloudTransport.origin, "enabled": true, "pair": ["s": 1],
                                     "id": "old", "token": "fixture"]
        XCTAssertEqual(CloudChannel.Access(valid)?.generation, "old")
        XCTAssertEqual(CloudChannel.Access(valid.merging(["generation": "next"]) { _, v in v })?.generation, "next")
        for change in [["enabled": false], ["origin": "http://localhost/"], ["pair": NSNull()],
                       ["access": ["active": false]], ["token": ""], ["generation": ""]] as [[String: Any]] {
            XCTAssertNil(CloudChannel.Access(valid.merging(change) { _, v in v }))
        }
    }
}
