import XCTest
@testable import AgentCore

final class CloudTests: XCTestCase {
    func testWebCryptoInteroperability() throws {
        // Generated with extension/cloud-client.js using the public all-zero test key.
        var input: [String: Any] = [
            "key": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            "blob": "FNwL1WG20xOo+VK2ak9olBtT5lU2ELwN1GeqedWzNRgBSxUEpJjDS8NEuNi6XE9Ogk7f",
            "context": "BookmarkSync/v1/alice/9",
        ]
        let decoded = try CloudTransport.crypt("decrypt", input) as? [String: String]
        XCTAssertEqual(decoded?["title"], "书签 🔐")
        input["context"] = "BookmarkSync/v1/alice/10"
        XCTAssertThrowsError(try CloudTransport.crypt("decrypt", input))
        input["value"] = decoded
        input["blob"] = try CloudTransport.crypt("encrypt", input)
        XCTAssertEqual(try CloudTransport.crypt("decrypt", input) as? [String: String], decoded)
    }

    func testDisabledTickDoesNotReadSafariOrContactServer() throws {
        let url = try XCTUnwrap(Bundle.module.url(forResource: "engine", withExtension: "js", subdirectory: "Resources"))
        let host = try EngineHost(script: String(contentsOf: url)) { method, _, reply in
            XCTAssertEqual(method, "cloud.load")
            reply(.success(["enabled": false]))
        }
        _ = try host.handleSync("cloud", ["action": "tick"])
    }
}

import SafariBookmarks

extension CloudTests {
    func testCloudMergeAgainstSafariPlist() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fixtureData().write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let safari = SafariStore(url: url)
        let key = Data(repeating: 12, count: 32).base64EncodedString()
        let bar: [String: Any] = ["id": "root:bar", "kind": "folder", "title": "", "children": [
            ["id": "h" + String(repeating: "a", count: 32), "kind": "bookmark", "title": "Cloud",
             "url": "https://cloud.test/"]
        ]]
        let other: [String: Any] = ["id": "root:other", "kind": "folder", "title": "", "children": []]
        let data: [String: Any] = ["version": 1, "tree": ["roots": ["root:bar": bar, "root:other": other]]]
        let sealed = try CloudTransport.crypt("encrypt", ["key": key, "context": "BookmarkSync/v1/alice/1", "value": data])
        var profile: [String: Any] = ["key": key, "name": "alice", "rev": 1, "enabled": true]
        var snapshot: [String: Any] = ["rev": 1, "blob": sealed]
        let js = try XCTUnwrap(Bundle.module.url(forResource: "engine", withExtension: "js", subdirectory: "Resources"))
        let host = try EngineHost(script: String(contentsOf: js)) { method, params, reply in
            let p = params as? [String: Any] ?? [:]
            do {
                switch method {
                case "settings.load": reply(.success(["localEnabled": false]))
                case "cloud.load": reply(.success(profile))
                case "cloud.save":
                    profile = try XCTUnwrap(p["profile"] as? [String: Any])
                    reply(.success(nil))
                case "cloud.request":
                    if let put = p["data"] as? [String: Any] {
                        XCTAssertEqual(put["rev"] as? Int, 1)
                        snapshot = ["rev": 2, "blob": try XCTUnwrap(put["blob"])]
                    }
                    reply(.success(snapshot))
                case "cloud.encrypt", "cloud.decrypt":
                    reply(.success(try CloudTransport.crypt(String(method.dropFirst(6)), p)))
                case "endpoint.read":
                    let read = try safari.readNormalized()
                    reply(.success(["tree": try JSON.value(read.tree), "fingerprint": read.fingerprint]))
                case "endpoint.apply":
                    var options = SafariStore.ApplyOptions()
                    options.backup = false // never write test fixtures into the user's backups
                    options.expectedFingerprint = (p["opts"] as? [String: Any])?["expectedFingerprint"] as? String
                    XCTAssertNotNil(options.expectedFingerprint)
                    let result = try safari.apply(JSON.decode([SafariOp].self, from: p["ops"] ?? []), options: options)
                    reply(.success(["applied": result.applied]))
                default: XCTFail(method); reply(.failure(AgentError("unexpected", method)))
                }
            } catch { reply(.failure(AgentError("test", String(describing: error)))) }
        }
        let preview = try XCTUnwrap(host.handleSync("cloud", ["action": "scan"]) as? [String: Any])
        let id = try XCTUnwrap(preview["scanId"] as? String)
        let r = try XCTUnwrap(host.handleSync("cloud", ["action": "run", "scanId": id]) as? [String: Any])
        XCTAssertEqual(r["rev"] as? Int, 2)
        XCTAssertEqual(r["pending"] as? Int, 0)
        XCTAssertEqual(try safari.readNormalized().stats.bookmarks, 6)
        let again = try XCTUnwrap(host.handleSync("cloud", ["action": "scan"]) as? [String: Any])
        XCTAssertEqual((again["items"] as? [Any])?.count, 0)
    }
}
