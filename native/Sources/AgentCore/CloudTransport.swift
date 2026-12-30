import Foundation
import CryptoKit
import Security

/// The agent, not the web view, owns networking and the persisted session.
final class CloudTransport: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    static let origin = "https://bookmarksync.vvanlab.com"
    static var enabled: Bool {
        FileManager.default.fileExists(atPath: Paths.support.appendingPathComponent("cloud.enabled").path)
    }

    private let queue = DispatchQueue(label: "bmsync.cloud")
    private let state = Paths.support.appendingPathComponent("cloud.json")
    private let credentials: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: AppInfo.bundleID + ".cloud",
        kSecAttrAccount as String: "current",
    ]

    private lazy var session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.urlCredentialStorage = nil
        cfg.urlCache = nil
        cfg.timeoutIntervalForResource = 25
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    static func crypt(_ method: String, _ p: [String: Any]) throws -> Any {
        let bad = AgentError("badKey", "badKey")
        guard let raw = p["key"] as? String, let bytes = Data(base64Encoded: raw),
              bytes.count == 32, bytes.base64EncodedString() == raw else { throw bad }
        if method == "importKey" { return raw }
        let key = SymmetricKey(data: bytes)
        guard let context = p["context"] as? String else { throw bad }
        let aad = Data(context.utf8)
        if method == "encrypt", let obj = p["value"] {
            let box = try AES.GCM.seal(JSON.data(obj), using: key, authenticating: aad)
            guard let data = box.combined else { throw bad }
            return data.base64EncodedString()
        }
        guard let blob = p["blob"] as? String, let data = Data(base64Encoded: blob),
              let box = try? AES.GCM.SealedBox(combined: data),
              let plain = try? AES.GCM.open(box, using: key, authenticating: aad) else { throw bad }
        return try JSON.object(plain)
    }

    private func load() throws -> Any? {
        guard FileManager.default.fileExists(atPath: state.path) else { return nil }
        var profile = try JSON.object(Data(contentsOf: state))
        var query = credentials
        query[kSecReturnData as String] = true
        var value: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &value) == errSecSuccess,
              let data = value as? Data, let secret = try? JSON.object(data),
              let id = profile["id"] as? String, secret["id"] as? String == id else {
            throw AgentError("keychain", "keychain")
        }
        profile["token"] = secret["token"]
        profile["key"] = secret["key"]
        return profile
    }

    func removeLocalSession() throws { try save(nil) }

    private func save(_ value: Any?) throws {
        let flag = Paths.support.appendingPathComponent("cloud.enabled")
        guard var profile = value as? [String: Any] else {
            if FileManager.default.fileExists(atPath: state.path) { try FileManager.default.removeItem(at: state) }
            try? FileManager.default.removeItem(at: flag)
            let result = SecItemDelete(credentials as CFDictionary)
            guard result == errSecSuccess || result == errSecItemNotFound else { throw AgentError("keychain", "keychain") }
            return
        }
        guard let key = profile.removeValue(forKey: "key") as? String,
              let token = profile.removeValue(forKey: "token") as? String,
              let id = profile["id"] as? String else { throw AgentError("badSession", "badSession") }
        let secret = try JSON.data(["key": key, "token": token, "id": id])
        let changes = [kSecValueData as String: secret]
        var result = SecItemUpdate(credentials as CFDictionary, changes as CFDictionary)
        if result == errSecItemNotFound {
            var item = credentials
            item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            item[kSecValueData as String] = secret
            result = SecItemAdd(item as CFDictionary, nil)
        }
        guard result == errSecSuccess else { throw AgentError("keychain", "keychain") }
        try JSON.data(profile).write(to: state, options: .atomic)
        chmod(state.path, 0o600)
        if profile["enabled"] as? Bool == true {
            try Data().write(to: flag, options: .atomic)
        } else { try? FileManager.default.removeItem(at: flag) }
    }

    private func request(_ p: [String: Any], _ reply: @escaping EngineHost.Reply) throws {
        guard p["origin"] as? String == Self.origin, let path = p["path"] as? String,
              ["snapshot", "logout", "login", "initialize", "account"].contains(path),
              let url = URL(string: Self.origin + "/v1/" + path) else { throw AgentError("badOrigin", "badOrigin") }
        var req = URLRequest(url: url, timeoutInterval: 20)
        if let token = p["token"] as? String { req.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        if let known = p["known"] as? Int { req.setValue("\"\(known)\"", forHTTPHeaderField: "If-None-Match") }
        if let data = p["data"] as? [String: Any] {
            req.httpMethod = path == "snapshot" ? "PUT" : "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSON.data(data)
        }
        session.dataTask(with: req) { data, response, error in
            guard error == nil, let http = response as? HTTPURLResponse, let data = data,
                  data.count <= 8500000, let obj = try? JSON.object(data) else {
                reply(.failure(AgentError("network", "network"))); return
            }
            guard http.statusCode == 200 else {
                let code = obj["error"] as? String ?? "httpError"
                reply(.failure(AgentError(code, code))); return
            }
            reply(.success(obj))
        }.resume()
    }

    func call(_ method: String, _ p: [String: Any], _ reply: @escaping EngineHost.Reply) {
        queue.async {
            do {
                switch method {
                case "generate": reply(.success(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0).base64EncodedString() }))
                case "importKey", "encrypt", "decrypt": reply(.success(try Self.crypt(method, p)))
                case "load": reply(.success(try self.load()))
                case "save": try self.save(p["profile"]); reply(.success(nil))
                case "request": try self.request(p, reply)
                default: throw AgentError("badRequest", "badRequest")
                }
            } catch let e as AgentError { reply(.failure(e)) }
            catch { reply(.failure(AgentError("cloudStorage", "cloudStorage"))) }
        }
    }
}
