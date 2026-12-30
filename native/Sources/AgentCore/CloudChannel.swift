import Foundation
import Network

/// The agent holds a single authenticated response open, with no application
/// keepalives. Use the same fixed origin as the snapshot transport.
final class CloudChannel: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    struct Access: Equatable {
        let token: String
        let generation: String
        init?(_ profile: [String: Any]?) {
            guard let p = profile, p["enabled"] as? Bool == true, p["pair"] is [String: Any],
                  (p["access"] as? [String: Any])?["active"] as? Bool != false,
                  p["origin"] as? String == CloudTransport.origin,
                  let token = p["token"] as? String, !token.isEmpty,
                  let generation = (p["generation"] ?? p["id"]) as? String, !generation.isEmpty else { return nil }
            self.token = token
            self.generation = generation
        }
    }
    struct Frame: Decodable {
        let type: String
        let rev: Int
    }
    struct Decoder {
        private var buffer = Data()

        mutating func append(_ data: Data) throws -> [Frame] {
            var result = [Frame]()
            for byte in data {
                if byte == 10 {
                    let frame = try JSONDecoder().decode(Frame.self, from: buffer)
                    guard (frame.type == "ready" || frame.type == "change"), frame.rev > 0
                    else { throw AgentError("badResponse", "Invalid notification") }
                    result.append(frame)
                    buffer.removeAll(keepingCapacity: true)
                } else {
                    guard buffer.count < 256 else { throw AgentError("badResponse", "Oversized notification") }
                    buffer.append(byte)
                }
            }
            return result
        }
    }

    private let queue = DispatchQueue(label: "bmsync.notifications")
    private var profile: Access?
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var monitor: NWPathMonitor?
    private var offline = false
    private var retry: DispatchWorkItem?
    private var opening: DispatchWorkItem?
    private var attempts = 0
    private var decoder = Decoder()
    private var state = "off"
    private let event: (String, Int?, String) -> Void
    private let stateChanged: () -> Void
    var status: String { queue.sync { state } }

    init(event: @escaping (String, Int?, String) -> Void, stateChanged: @escaping () -> Void) {
        self.event = event
        self.stateChanged = stateChanged
    }

    func configure(_ access: Access?, recover: Bool = false) {
        queue.async { [weak self] in
            guard let self, self.profile != access || recover else { return }
            self.close()
            self.profile = access
            self.attempts = 0
            guard access != nil else {
                self.monitor?.cancel()
                self.monitor = nil
                self.session?.invalidateAndCancel()
                self.session = nil
                self.offline = false
                self.update("off")
                return
            }
            if self.monitor == nil {
                let observer = NWPathMonitor()
                observer.pathUpdateHandler = { [weak self, weak observer] path in
                    guard let self, self.monitor === observer else { return }
                    let wasOffline = self.offline
                    self.offline = path.status != .satisfied
                    if self.offline {
                        self.close()
                        self.update("offline")
                    } else if wasOffline, let access = self.profile {
                        self.attempts = 0
                        self.open()
                        self.event("recovery", nil, access.generation)
                    }
                }
                self.monitor = observer
                observer.start(queue: self.queue)
            }
            self.open()
        }
    }

    private func update(_ value: String) {
        guard value != state else { return }
        state = value
        stateChanged()
    }

    private func close() {
        task?.cancel()
        task = nil
        retry?.cancel()
        retry = nil
        opening?.cancel()
        opening = nil
        decoder = Decoder()
    }

    private func open() {
        guard !offline, task == nil, let profile,
              let url = URL(string: CloudTransport.origin + "/v1/changes") else { return }
        if session == nil {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            config.urlCredentialStorage = nil
            config.urlCache = nil
            // The lifetime is bounded by the device session. A 60 s read timeout
            // would silently reintroduce a periodic reconnect while idle.
            config.timeoutIntervalForRequest = 31 * 86400
            config.timeoutIntervalForResource = 31 * 86400
            session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        }
        var req = URLRequest(url: url, timeoutInterval: 31 * 86400)
        req.setValue("Bearer " + profile.token, forHTTPHeaderField: "Authorization")
        req.setValue("application/x-ndjson", forHTTPHeaderField: "Accept")
        guard let next = session?.dataTask(with: req) else { return }
        task = next
        let deadline = DispatchWorkItem { [weak self, weak next] in
            guard let self, let next, next === self.task, self.state == "connecting" else { return }
            self.disconnected()
        }
        opening = deadline
        queue.asyncAfter(deadline: .now() + 20, execute: deadline)
        update("connecting")
        next.resume()
    }

    private func disconnected() {
        close()
        update("offline")
        let waits: [Double] = [15, 90, 600]
        guard !offline, profile != nil, attempts < waits.count else { return }
        // Do not reset the retry budget just because a proxy sent 200 OK.
        // An idle timeout must never turn into a permanent reconnect loop.
        let seconds = waits[attempts] * Double.random(in: 0.85...1.15)
        attempts += 1
        let pending = DispatchWorkItem { [weak self] in self?.open() }
        retry = pending
        queue.asyncAfter(deadline: .now() + seconds, execute: pending)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        queue.async { [weak self] in
            guard let self, self.task === dataTask, let http = response as? HTTPURLResponse else {
                completionHandler(.cancel)
                return
            }
            if http.statusCode == 200 && http.mimeType == "application/x-ndjson" {
                completionHandler(.allow)
                return
            }
            completionHandler(.cancel)
            if [401, 403, 404, 410, 426].contains(http.statusCode) {
                self.close()
                self.update("unavailable")
                if [401,403].contains(http.statusCode), let profile = self.profile {
                    self.event("recovery", nil, profile.generation)
                }
            } else { self.disconnected() }
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        queue.async { [weak self] in
            guard let self, self.task === dataTask, let profile = self.profile else { return }
            do {
                for frame in try self.decoder.append(data) {
                    self.opening?.cancel()
                    self.opening = nil
                    self.update("connected")
                    if frame.type == "change" { self.attempts = 0 }
                    self.event("remote", frame.rev, profile.generation)
                }
            } catch { self.disconnected() }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        queue.async { [weak self] in
            guard let self, self.task === task else { return }
            self.disconnected()
        }
    }
}
