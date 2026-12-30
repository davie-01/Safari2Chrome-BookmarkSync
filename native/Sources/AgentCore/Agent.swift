import Foundation
import AppKit
import SafariBookmarks

/// Long-running agent. Owns Safari file access (Full Disk Access is granted to
/// BookmarkSync.app), the sync state, and the sync engine (JavaScriptCore). Browser
/// extensions connect through the native messaging host and act as endpoints: the agent
/// sends them RPCs to read/write their bookmarks.
///
/// Wire format: newline-delimited JSON over a user-only Unix socket.
///   request   {"id": 1, "type": "engine.scan", "params": {...}}  ->  {"id": 1, "ok": true, "result": ...}
///   event     {"event": "bookmarks.changed", ...}                  (either direction, no reply)
///   agent RPC {"rpc": 7, "method": "read", "params": {...}}       ->  {"rpcReply": 7, "ok": true, "result": ...}
///   host      {"type": "host.hello", "browserPath": "..."}         (sent once by the native host)
public final class Agent {
    final class Conn {
        let fd: Int32
        let writeLock = NSLock()
        let lock = NSLock()
        var endpoint: [String: Any]?
        var browserPath: String?
        var pending: [Int: EngineHost.Reply] = [:]
        var connectedAt = Date()
        init(fd: Int32) { self.fd = fd }
    }

    let safari: SafariStore
    let state: StateStore
    let socketPath: String
    let work = DispatchQueue(label: "bmsync.agent.work")
    let requests = DispatchQueue(label: "bmsync.agent.requests", attributes: .concurrent)
    private var conns: [Int32: Conn] = [:]
    private let connsLock = NSLock()
    private var rpcSeq = 0
    private let cloud = CloudTransport()
    private var cloudWake: DispatchWorkItem?
    private var channel: CloudChannel!
    private var shadowTimer: DispatchSourceTimer?
    private var lastStat: (mtime: TimeInterval, size: Int)?
    /// Fingerprint of the Safari tree the engine sees (see safariTreeFingerprint).
    private var lastTreeFP: String?
    private var lastRunning: Bool?
    private var engine: EngineHost?
    private var autoTimer: DispatchWorkItem?
    /// Consecutive auto-sync retries after a transient failure (only touched on `work`).
    private var autoRetries = 0
    /// Bumped by every change that may need syncing, so a run can tell whether more came in
    /// while it ran (only touched on `work`).
    private var generation = 1
    static let maxAutoRetries = 5
    private var kv: [String: Any] = [:]

    public init(safari: SafariStore? = nil, state: StateStore = StateStore(), socketPath: String = Paths.socket.path) {
        self.safari = safari ?? SafariStore(url: Agent.configuredSafariURL())
        self.state = state
        self.socketPath = socketPath
        self.channel = CloudChannel(event: { [weak self] reason, rev, generation in
            self?.signalCloud(reason, rev: rev, generation: generation)
        }, stateChanged: { [weak self] in self?.broadcast(["event": "cloud.changed"]) })
    }

    /// settings.safariPath (a Bookmarks.plist or a folder containing one) or the default.
    static func configuredSafariURL() -> URL {
        guard let s = Agent.readSettings()?["safariPath"] as? String, !s.isEmpty else { return Paths.safariBookmarks }
        var u = URL(fileURLWithPath: (s as NSString).expandingTildeInPath)
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: u.path, isDirectory: &isDir), isDir.boolValue {
            u = u.appendingPathComponent("Bookmarks.plist")
        }
        return u
    }

    static var settingsURL: URL { Paths.support.appendingPathComponent("settings.json") }
    static var kvURL: URL { Paths.support.appendingPathComponent("ui-state.json") }

    static func readSettings() -> [String: Any]? {
        guard let d = try? Data(contentsOf: settingsURL) else { return nil }
        return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    }

    public func run() throws -> Never {
        signal(SIGPIPE, SIG_IGN)
        try Paths.ensureDir(Paths.support)
        try Agent.acquireSingleInstanceLock()
        let fd = try listen()
        if let d = try? Data(contentsOf: Agent.kvURL), let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] { kv = o }
        do {
            engine = try EngineHost(script: try EngineHost.bundledScript(), native: { [weak self] m, p, r in self?.nativeCall(m, p, r) })
        } catch {
            Log.error("engine unavailable: \(error)")
        }
        Log.info("agent \(AppInfo.version) listening on \(socketPath); safari=\(safari.url.path) access=\(safari.access().rawValue) engine=\(engine != nil)")
        startWatcher()
        startShadowPoll()
        configureCloud(recover: true)
        scheduleAuto("start") // whatever changed while no agent was running
        if CommandLine.arguments.contains("--exit-with-parent") { startParentWatch() }
        work.async { self.startMaintenance() }
        Thread.detachNewThread { [self] in acceptLoop(fd) }
        // The main thread runs the run loop: NSWorkspace delivers Safari launch/quit there.
        // A port with nothing on it keeps run() from returning without ever waking it.
        RunLoop.main.add(NSMachPort(), forMode: .default)
        RunLoop.main.run()
        fatalError("main run loop exited")
    }

    private func signalCloud(_ reason: String, rev: Int? = nil, generation: String? = nil) {
        guard CloudTransport.enabled || reason == "reset" else { return }
        var p: [String: Any] = ["action": reason]
        if let rev { p["rev"] = rev }
        if let generation { p["generation"] = generation }
        engine?.handle("wake", p) { [weak self] result in
            if reason == "flush" {
                if !CloudTransport.enabled { self?.configureCloud() }
                self?.afterCloud(try? result.get())
            }
            if case .failure(let error) = result, error.code != "busy" {
                Log.warn("cloud event \(reason) failed: \(error.code)")
            }
        }
    }

    private func configureCloud(recover: Bool = false) {
        if !CloudTransport.enabled {
            channel.configure(nil)
            work.async { [weak self] in
                guard let self else { return }
                self.cloudWake?.cancel()
                self.cloudWake = nil
                if self.kv["cloudWork"] != nil { self.signalCloud("reset") }
            }
            return
        }
        cloud.call("load", [:]) { [weak self] result in
            guard let self else { return }
            let access = CloudChannel.Access((try? result.get()) as? [String: Any])
            self.channel.configure(access, recover: recover)
            if let access, recover {
                self.signalCloud("recovery", generation: access.generation)
            }
        }
    }

    // Only a pending change, preview, or failed transfer can arm this one-shot.
    private func armCloud(_ due: Double?) {
        cloudWake?.cancel()
        cloudWake = nil
        guard let due, CloudTransport.enabled else { return }
        let item = DispatchWorkItem { [weak self] in self?.signalCloud("flush") }
        cloudWake = item
        let seconds = max(0, due / 1000 - Date().timeIntervalSince1970)
        work.asyncAfter(deadline: .now() + seconds, execute: item)
    }

    private func afterCloud(_ value: Any?) {
        let r = value as? [String: Any]
        if (r?["received"] as? Int ?? 0) > 0 {
            scheduleAuto("cloud.changed", bookmarksChanged: true)
        }
        broadcast(["event": "cloud.changed"])
    }

    private func acceptLoop(_ fd: Int32) -> Never {
        var wait: UInt32 = 1 // a failure that lasts (out of descriptors) backs off, logged once
        while true {
            let c = accept(fd, nil, nil)
            if c < 0 {
                if errno == EINTR { continue }
                if wait == 1 { Log.error("accept errno=\(errno); retrying with backoff") }
                sleep(wait)
                wait = min(wait * 2, 60)
                continue
            }
            wait = 1
            var one: Int32 = 1
            setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
            guard peerIsSameUser(c) else { Log.warn("rejected peer with different uid"); close(c); continue }
            let conn = Conn(fd: c)
            connsLock.lock(); conns[c] = conn; connsLock.unlock()
            Thread.detachNewThread { [weak self] in self?.serve(conn) }
        }
    }

    /// Only one agent may own the socket and the state; a second one exits instead of
    /// stealing the socket (the app starts a temporary agent when the resident one is off).
    private static var lockFD: Int32 = -1
    static func acquireSingleInstanceLock() throws {
        let path = Paths.support.appendingPathComponent("agent.lock").path
        let fd = open(path, O_CREAT | O_RDWR, 0o600)
        guard fd >= 0 else { throw AgentError("lock", "cannot open \(path): errno=\(errno)") }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            close(fd)
            throw AgentError("alreadyRunning", "another BookmarkSync agent is already running")
        }
        lockFD = fd
    }

    /// Temporary agents started by the app must not outlive it, even if the app is killed
    /// without a chance to clean up. The app holds the write end of our stdin: the kernel
    /// closes it when the app goes, however it goes, and our read sees end of file.
    private var parentExit: DispatchSourceProcess?

    func startParentWatch() {
        Thread.detachNewThread { [self] in
            var b: UInt8 = 0
            while read(STDIN_FILENO, &b, 1) > 0 {} // the app never writes; this waits for EOF
            let parent = getppid()
            if parent == 1 { parentGone() }
            // stdin was not the app's pipe (started by hand, or /dev/null): watch the parent itself
            let src = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: work)
            src.setEventHandler { [weak self] in self?.parentGone() }
            src.resume()
            work.async { self.parentExit = src }
            if getppid() != parent { parentGone() } // it left while we were registering
        }
    }

    private func parentGone() -> Never {
        Log.info("parent app exited; temporary agent stopping")
        exit(0)
    }

    func listen() throws -> Int32 {
        unlink(socketPath)
        var addr = try unixAddress(socketPath)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw AgentError("socket", "socket() errno=\(errno)") }
        let old = umask(0o077)
        defer { umask(old) }
        let r = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard r == 0 else { throw AgentError("socket", "bind errno=\(errno)") }
        chmod(socketPath, 0o600)
        guard Darwin.listen(fd, 16) == 0 else { throw AgentError("socket", "listen errno=\(errno)") }
        return fd
    }

    func peerIsSameUser(_ fd: Int32) -> Bool {
        var uid: uid_t = 0, gid: gid_t = 0
        return getpeereid(fd, &uid, &gid) == 0 && uid == getuid()
    }

    // MARK: connection loop

    func serve(_ conn: Conn) {
        let reader = LineReader(fd: conn.fd)
        while let line = reader.next() {
            if line.isEmpty { continue }
            guard let msg = try? JSON.object(line) else { continue }
            if let rid = msg["rpcReply"] as? Int {
                conn.lock.lock(); let cb = conn.pending.removeValue(forKey: rid); conn.lock.unlock()
                if msg["ok"] as? Bool == true { cb?(.success(msg["result"])) }
                else {
                    let e = msg["error"] as? [String: Any]
                    cb?(.failure(AgentError(e?["code"] as? String ?? "rpcError", e?["message"] as? String ?? "endpoint error")))
                }
                continue
            }
            if let ev = msg["event"] as? String { handleEvent(conn, ev, msg); continue }
            if msg["type"] as? String == "host.hello" {
                conn.browserPath = msg["browserPath"] as? String
                continue
            }
            let reqId = msg["id"] ?? NSNull()
            requests.async {
                self.handleAsync(conn, msg) { result in
                    switch result {
                    case .success(let v): self.send(conn, ["id": reqId, "ok": true, "result": v ?? NSNull()])
                    case .failure(let e): self.send(conn, ["id": reqId, "ok": false, "error": ["code": e.code, "message": e.message]])
                    }
                }
            }
        }
        // disconnected
        connsLock.lock(); conns.removeValue(forKey: conn.fd); connsLock.unlock()
        conn.lock.lock(); let pend = conn.pending; conn.pending = [:]; conn.lock.unlock()
        for (_, cb) in pend { cb(.failure(AgentError("endpointGone", "browser disconnected"))) }
        close(conn.fd)
        if let id = conn.endpoint?["id"] as? String {
            Log.info("endpoint offline: \(id)")
            broadcast(["event": "endpoints.changed"])
        }
    }

    func send(_ conn: Conn, _ obj: [String: Any]) {
        guard var data = try? JSON.data(obj) else { return }
        data.append(0x0A)
        conn.writeLock.lock()
        _ = writeAll(conn.fd, data)
        conn.writeLock.unlock()
    }

    /// Sees every broadcast (tests).
    var broadcastObserver: (([String: Any]) -> Void)?

    func broadcast(_ obj: [String: Any]) {
        broadcastObserver?(obj)
        connsLock.lock(); let all = Array(conns.values); connsLock.unlock()
        for c in all where c.endpoint != nil || c.browserPath == nil { send(c, obj) }
    }

    func rpc(_ conn: Conn, _ method: String, _ params: Any?, timeout: TimeInterval = 90, _ reply: @escaping EngineHost.Reply) {
        conn.lock.lock()
        rpcSeq += 1
        let id = rpcSeq
        var done = false
        // weak: an answered RPC must not keep the connection around until the deadline
        let expire = DispatchWorkItem { [weak conn] in
            guard let conn = conn else { return }
            conn.lock.lock(); let cb = conn.pending.removeValue(forKey: id); conn.lock.unlock()
            cb?(.failure(AgentError("timeout", "browser did not answer \(method)")))
        }
        conn.pending[id] = { r in
            expire.cancel()
            conn.lock.lock(); let first = !done; done = true; conn.lock.unlock()
            if first { reply(r) }
        }
        conn.lock.unlock()
        send(conn, ["rpc": id, "method": method, "params": params ?? NSNull()])
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: expire)
    }

    // MARK: events from browsers

    func handleEvent(_ conn: Conn, _ ev: String, _ msg: [String: Any]) {
        switch ev {
        case "bookmarks.changed": scheduleAuto("\(conn.endpoint?["id"] as? String ?? "?"):changed", bookmarksChanged: true)
        default: break
        }
    }

    // MARK: endpoints

    static let browserNames: [String: String] = [
        "chrome": "Chrome", "chrome-beta": "Chrome Beta", "chrome-dev": "Chrome Dev", "chrome-canary": "Chrome Canary",
        "chromium": "Chromium", "edge": "Edge", "edge-beta": "Edge Beta", "edge-dev": "Edge Dev", "edge-canary": "Edge Canary",
        "brave": "Brave", "vivaldi": "Vivaldi", "arc": "Arc", "opera": "Opera", "yandex": "Yandex",
    ]

    static func browserKey(fromPath p: String?) -> String? {
        guard let p = p else { return nil }
        let table: [(String, String)] = [
            ("Google Chrome Canary.app", "chrome-canary"), ("Google Chrome Dev.app", "chrome-dev"), ("Google Chrome Beta.app", "chrome-beta"),
            ("Google Chrome.app", "chrome"), ("Microsoft Edge Canary.app", "edge-canary"), ("Microsoft Edge Dev.app", "edge-dev"),
            ("Microsoft Edge Beta.app", "edge-beta"), ("Microsoft Edge.app", "edge"), ("Brave Browser", "brave"), ("Vivaldi.app", "vivaldi"),
            ("Arc.app", "arc"), ("Opera.app", "opera"), ("Yandex.app", "yandex"), ("Chromium.app", "chromium"),
        ]
        return table.first { p.contains($0.0) }?.1
    }

    func chromiumConns() -> [Conn] {
        connsLock.lock(); defer { connsLock.unlock() }
        return conns.values.filter { $0.endpoint != nil }.sorted { $0.connectedAt < $1.connectedAt }
    }

    func conn(forEndpoint id: String) -> Conn? {
        chromiumConns().last { ($0.endpoint?["id"] as? String) == id }
    }

    func endpointList() -> [[String: Any]] {
        let settings = Agent.readSettings() ?? [:]
        let prefs = settings["endpoints"] as? [String: Any] ?? [:]
        let nameOverride = { (id: String) in (prefs[id] as? [String: Any])?["name"] as? String }
        var list: [[String: Any]] = [[
            "id": "safari", "kind": "safari", "browser": "safari",
            "name": nameOverride("safari") ?? "Safari",
            "online": safari.access() == .ok,
        ]]
        var seen: [String: Int] = [:]
        var byId: [String: [String: Any]] = [:]
        for c in chromiumConns() {
            guard let ep = c.endpoint, let id = ep["id"] as? String else { continue }
            let browser = Agent.browserKey(fromPath: c.browserPath) ?? (ep["browser"] as? String) ?? "chromium"
            seen[browser, default: 0] += 1
            let base = Agent.browserNames[browser] ?? browser.capitalized
            let n = seen[browser]!
            byId[id] = [
                "id": id, "kind": "chromium", "browser": browser,
                "name": nameOverride(id) ?? (ep["profileLabel"] as? String).map { "\(base) · \($0)" } ?? (n > 1 ? "\(base) \(n)" : base),
                "online": true,
            ]
        }
        list.append(contentsOf: byId.values.sorted { ($0["name"] as? String ?? "") < ($1["name"] as? String ?? "") })
        return list
    }

    // MARK: requests

    func handleAsync(_ conn: Conn, _ req: [String: Any], _ reply: @escaping EngineHost.Reply) {
        let type = req["type"] as? String ?? ""
        if type.hasPrefix("engine.") {
            guard let engine = engine else { reply(.failure(AgentError("engineUnavailable", "sync engine failed to load; see agent.log"))); return }
            let method = String(type.dropFirst("engine.".count))
            engine.handle(method, req["params"]) { [weak self] r in
                if method == "run" || method == "autoRun" { self?.afterRun() }
                if method == "cloud", let p = req["params"] as? [String: Any],
                   let action = p["action"] as? String {
                    if ["run", "connect", "enable", "logout", "scan", "refreshAccess", "check", "cancel"].contains(action) {
                        self?.signalCloud("release")
                        if action != "scan" && action != "cancel" || !CloudTransport.enabled {
                            let reconnect = action == "check" && self?.channel.status != "connected"
                            self?.configureCloud(recover: reconnect || (action == "enable" && p["enabled"] as? Bool == true))
                        }
                        self?.afterCloud(try? r.get())
                    }
                    if case .success(let value) = r, var status = value as? [String: Any], status["linked"] != nil {
                        status["channel"] = self?.channel.status ?? "off"
                        reply(.success(status))
                        return
                    }
                }
                if method == "saveSettings" { self?.settingsChanged() }
                reply(r)
            }
            return
        }
        if type == "endpoint.hello" {
            guard let ep = req["endpoint"] as? [String: Any], let id = ep["id"] as? String, !id.isEmpty else {
                reply(.failure(AgentError("badRequest", "missing endpoint id"))); return
            }
            // one live connection per endpoint id
            for other in chromiumConns() where other !== conn && (other.endpoint?["id"] as? String) == id { other.endpoint = nil }
            conn.endpoint = ep
            Log.info("endpoint online: \(id) browser=\(Agent.browserKey(fromPath: conn.browserPath) ?? ep["browser"] as? String ?? "?")")
            broadcast(["event": "endpoints.changed"])
            scheduleAuto("\(id):online")
            let me = endpointList().first { ($0["id"] as? String) == id }
            reply(.success(["endpoint": me ?? [:], "version": AppInfo.version]))
            return
        }
        // The app has no chrome.bookmarks of its own: browser-side work (e.g. restoring the
        // order from an HTML export) is forwarded to a connected browser endpoint.
        if type == "endpoint.rpc" {
            let wanted = req["endpointId"] as? String
            let target = wanted.flatMap { self.conn(forEndpoint: $0) }
                ?? chromiumConns().first { $0.endpoint != nil }
            guard let target = target else {
                reply(.failure(AgentError("noEndpoint", "没有在线的浏览器端；请打开装了 BookmarkSync 扩展的浏览器")))
                return
            }
            guard let method = req["method"] as? String else {
                reply(.failure(AgentError("badRequest", "missing method"))); return
            }
            rpc(target, method, req["params"], timeout: 180, reply)
            return
        }
        work.async {
            do { reply(.success(try self.handle(req))) }
            catch let e as AgentError { reply(.failure(e)) }
            catch { reply(.failure(AgentError("internal", "\(error)"))) }
        }
    }

    /// Simple synchronous requests (always on `work`).
    func handle(_ req: [String: Any]) throws -> Any {
        let type = req["type"] as? String ?? ""
        switch type {
        case "ping":
            return ["pong": true]
        case "hello", "status":
            ensureSafariWatch() // a UI asking: maybe Full Disk Access was just granted
            let st = safari.stat()
            return [
                "version": AppInfo.version,
                "agentPid": Int(getpid()),
                "executable": Installer.executablePath,
                "safariPath": safari.url.path,
                "safariAccess": safari.access().rawValue,
                "safariRunning": SafariStore.safariRunning(),
                "safariMtime": st?.mtime ?? 0,
                "supportDir": Paths.support.path,
                "engine": engine != nil,
                "endpoints": endpointList(),
            ] as [String: Any]
        case "state.reset":
            try state.reset()
            kvSet("pending", nil)
            return ["revision": 0]
        case "storage.stats":
            return Cleanup.stats()
        case "storage.clean":
            let st = Agent.readSettings() ?? [:]
            let p = (req["params"] as? [String: Any]) ?? req
            let dry = p["dryRun"] as? Bool ?? false
            let report = Cleanup.clean(
                what: p["what"] as? String ?? "all",
                backupDays: p["backupDays"] as? Int ?? st["backupDays"] as? Int ?? Cleanup.defaultBackupDays,
                logDays: p["logDays"] as? Int ?? st["logDays"] as? Int ?? Cleanup.defaultLogDays,
                keepMinBackups: st["backupKeepMin"] as? Int ?? Cleanup.defaultKeepMinBackups,
                dryRun: dry)
            if !dry { Log.info("cleanup (manual): \(Cleanup.describe(report))") }
            return report
        case "uninstall.plan":
            return Uninstall.plan().map { ["path": $0.path, "label": $0.label, "bytes": $0.bytes, "dir": $0.isDirectory] }
        case "uninstall.run":
            let r = Uninstall.run(trashApp: false)
            return ["removed": r.removed, "failed": r.failed.map { ["path": $0.path, "error": $0.error] },
                    "bytes": r.bytes, "residue": r.residue]
        case "backups.list":
            let names = (try? FileManager.default.contentsOfDirectory(atPath: Paths.backups.path)) ?? []
            return names.filter { $0.hasPrefix("Bookmarks-") }.sorted().reversed().map { n -> [String: Any] in
                let p = Paths.backups.appendingPathComponent(n).path
                let size = ((try? FileManager.default.attributesOfItem(atPath: p))?[.size] as? Int) ?? 0
                return ["name": n, "path": p, "size": size]
            }
        case "log":
            let lvl = (req["level"] as? String ?? "info").uppercased()
            let msg = (req["message"] as? String ?? "").prefix(2000)
            Log.shared.write("EXT-\(lvl)", String(msg))
            return ["ok": true]
        case "reveal":
            let what = req["what"] as? String ?? "backups"
            // "backup" + a file name selects that backup in Finder (history detail view)
            if what == "backup", let name = req["name"] as? String, !name.contains("/") {
                let file = Paths.backups.appendingPathComponent(name)
                if FileManager.default.fileExists(atPath: file.path) {
                    let p = Process()
                    p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
                    p.arguments = ["-R", file.path]
                    try? p.run()
                    return ["ok": true]
                }
            }
            let url = what == "logs" ? Paths.logs : Paths.backups
            try? Paths.ensureDir(url)
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            p.arguments = [url.path]
            try? p.run()
            return ["ok": true]
        default:
            throw AgentError("unknownType", "unknown request type '\(type)'")
        }
    }

    // MARK: natives for the engine

    func nativeCall(_ method: String, _ params: Any?, _ reply: @escaping EngineHost.Reply) {
        let p = params as? [String: Any] ?? [:]
        func onWork(_ body: @escaping () throws -> Any?) {
            work.async {
                do { reply(.success(try body())) }
                catch let e as AgentError { reply(.failure(e)) }
                catch { reply(.failure(AgentError("internal", "\(error)"))) }
            }
        }
        if method.hasPrefix("cloud.") {
            cloud.call(String(method.dropFirst(6)), p, reply)
            return
        }
        switch method {
        case "store.load":
            onWork { let (s, rev) = try self.state.load(); return ["state": (s as Any?) ?? NSNull(), "revision": rev] }
        case "store.save":
            onWork {
                guard let s = p["state"] else { throw AgentError("badRequest", "missing state") }
                return ["revision": try self.state.save(s, expectedRevision: p["expectedRevision"] as? Int ?? -1)]
            }
        case "settings.load":
            onWork { Agent.readSettings() }
        case "settings.save":
            onWork {
                guard let v = p["settings"] as? [String: Any] else { throw AgentError("badRequest", "missing settings") }
                try Paths.ensureDir(Paths.support)
                try JSONSerialization.data(withJSONObject: v, options: [.prettyPrinted, .sortedKeys]).write(to: Agent.settingsURL, options: [.atomic])
                return ["ok": true]
            }
        case "wake.arm":
            onWork { self.armCloud(p["due"] as? Double); return nil }
        case "kv.get":
            onWork { self.kv[p["key"] as? String ?? ""] }
        case "kv.set":
            onWork { self.kvSet(p["key"] as? String ?? "", p["value"]); return ["ok": true] }
        case "endpoints.list":
            onWork { self.endpointList() }
        case "endpoint.read":
            let id = p["id"] as? String ?? ""
            if id == "safari" {
                onWork {
                    let r = try self.safari.readNormalized()
                    return ["tree": try JSON.value(r.tree), "fingerprint": r.fingerprint]
                }
            } else if let c = conn(forEndpoint: id) {
                rpc(c, "read", p["prefs"], reply)
            } else {
                reply(.failure(AgentError("endpointOffline", "\(id) is not connected")))
            }
        case "endpoint.apply":
            let id = p["id"] as? String ?? ""
            let opts = p["opts"] as? [String: Any] ?? [:]
            if id == "safari" {
                onWork {
                    let ops = try JSON.decode([SafariOp].self, from: p["ops"] ?? [])
                    var o = SafariStore.ApplyOptions()
                    o.expectedFingerprint = opts["expectedFingerprint"] as? String
                    o.allowWhileSafariRunning = opts["allowWhileSafariRunning"] as? Bool ?? false
                    do {
                        let r = try self.safari.apply(ops, options: o)
                        self.lastStat = self.safari.stat() // our own write is not an external change
                        self.lastTreeFP = Agent.treeFingerprint(r.tree)
                        if r.applied > 0 && p["cloudSource"] as? Bool != true {
                            self.signalCloud("local")
                        }
                        if r.backup != nil { self.autoClean("backup") } // the only way backups grow
                        return ["applied": r.applied, "backup": (r.backup as Any?) ?? NSNull()]
                    } catch let e as AgentError where e.code == "safariRunning" {
                        return ["deferred": true, "reason": e.message]
                    }
                }
            } else if let c = conn(forEndpoint: id) {
                rpc(c, "apply", ["ops": p["ops"] ?? [], "prefs": opts], timeout: 300, reply)
            } else {
                reply(.failure(AgentError("endpointOffline", "\(id) is not connected")))
            }
        default:
            reply(.failure(AgentError("unknownNative", method)))
        }
    }

    func kvSet(_ key: String, _ value: Any?) {
        if let v = value, !(v is NSNull) { kv[key] = v } else { kv.removeValue(forKey: key) }
        if let d = try? JSONSerialization.data(withJSONObject: kv, options: [.fragmentsAllowed]) {
            try? d.write(to: Agent.kvURL, options: [.atomic])
        }
    }

    // MARK: resident mode

    func autoSettings() -> (on: Bool, delay: Double) {
        let s = Agent.readSettings() ?? [:]
        return ((s["localEnabled"] as? Bool ?? true) && (s["autoSync"] as? Bool ?? false), max(2, s["autoDelay"] as? Double ?? 5))
    }

    /// `bookmarksChanged`: tell the UIs their scan is stale. Start-up, settings changes and
    /// retries are not bookmark changes and must not say so.
    func scheduleAuto(_ reason: String, bookmarksChanged: Bool = false, extraDelay: Double = 0) {
        if bookmarksChanged { broadcast(["event": "changed", "reason": reason]) }
        let (on, delay) = autoSettings()
        guard on, engine != nil else { return }
        work.async {
            if !Agent.followUpReasons.contains(reason) {
                self.autoRetries = 0
                self.generation += 1
            }
            self.autoTimer?.cancel()
            let item = DispatchWorkItem { [weak self] in self?.runAuto(reason) }
            self.autoTimer = item
            DispatchQueue.global().asyncAfter(deadline: .now() + delay + extraDelay, execute: item)
        }
    }

    /// Runs scheduled by the scheduler itself, not by a change.
    static let followUpReasons: Set<String> = ["retry", "again"]

    func runAuto(_ reason: String) {
        guard let engine = engine else { return }
        let started = work.sync { generation }
        engine.handle("autoRun", nil) { [weak self] r in
            guard let self = self else { return }
            switch r {
            case .success(let v):
                if let d = v as? [String: Any], d["skipped"] == nil { Log.info("auto sync (\(reason)): ok=\(d["ok"] ?? "?") remaining=\(d["remaining"] ?? "?")") }
                self.broadcast(["event": "autoRun", "result": v ?? NSNull()])
            case .failure(let e):
                if e.code != "busy" { Log.warn("auto sync failed (\(reason)): \(e.code) \(e.message)") }
            }
            let outcome = Agent.autoOutcome(r)
            self.work.async { self.afterAuto(outcome, startedAt: started) }
            self.afterRun()
        }
    }

    // MARK: auto-sync scheduling (pure, tested)

    enum AutoOutcome: Equatable {
        case done       // in sync, or only decisions left for the user
        case transient  // busy, bookmarks moved mid-run, endpoint briefly away: worth retrying
        case failed     // needs something else to change first
    }

    enum AutoNext: Equatable {
        case idle
        case again              // changes arrived during the run
        case retry(after: Double)
        case giveUp
    }

    static let transientCodes: Set<String> = [
        "busy", "changedSinceScan", "staleState", "timeout", "endpointOffline", "endpointGone",
        "hostDisconnected", "concurrentModification",
    ]

    /// The engine reports most failures inside a successful reply (`skipped`, `ok: false`).
    static func autoOutcome(_ r: Result<Any?, AgentError>) -> AutoOutcome {
        switch r {
        case .failure(let e):
            return transientCodes.contains(e.code) ? .transient : .failed
        case .success(let v):
            guard let d = v as? [String: Any] else { return .failed }
            if let skipped = d["skipped"] as? String { return skipped == "busy" ? .transient : .done }
            if d["ok"] as? Bool == true { return .done }
            let errors = d["errors"] as? [[String: Any]] ?? []
            if errors.isEmpty { return .failed }
            // an endpoint write that stopped part-way (no code: a precondition no longer held)
            // is fixed by a fresh scan, like the coded transient ones
            let transient = errors.allSatisfy { e in
                (e["code"] as? String).map(transientCodes.contains) ?? (e["ep"] != nil)
            }
            return transient ? .transient : .failed
        }
    }

    static func nextAuto(_ outcome: AutoOutcome, changedMeanwhile: Bool, retries: Int, maxRetries: Int = maxAutoRetries) -> AutoNext {
        if changedMeanwhile { return .again }
        switch outcome {
        case .done, .failed: return .idle
        case .transient: return retries < maxRetries ? .retry(after: 5 * pow(2, Double(retries))) : .giveUp
        }
    }

    /// On `work`. A run that failed for good waits for the next change; nothing rescans on a timer.
    func afterAuto(_ outcome: AutoOutcome, startedAt started: Int) {
        switch Agent.nextAuto(outcome, changedMeanwhile: generation != started, retries: autoRetries) {
        case .idle: break
        case .again: scheduleAuto("again")
        case .retry(let after):
            autoRetries += 1
            scheduleAuto("retry", extraDelay: after)
        case .giveUp:
            Log.warn("auto sync: giving up after \(autoRetries) retries; waiting for the next change")
        }
    }

    func afterRun() {
        signalCloud("release")
        work.async { self.broadcast(["event": "pending", "pending": self.kv["pending"] ?? NSNull()]) }
    }

    func settingsChanged() {
        broadcast(["event": "settings.changed"]) // the other UIs show the new settings
        scheduleAuto("settings")
        work.async { self.autoClean("settings") } // retention may have changed
    }

    // MARK: maintenance, each on the event that makes it necessary (on `work`)

    func startMaintenance() {
        // installs and upgrades start the agent, so this covers them
        Installer.refreshNativeHostManifests()
        autoClean("start")
        watchBrowserLaunches()
        watchAppBundle()
    }

    /// Bundle ids of the Chromium browsers in Installer.chromiumDirs.
    static let chromiumBundleIDs: Set<String> = [
        "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary",
        "org.chromium.Chromium", "com.microsoft.edgemac", "com.microsoft.edgemac.Beta", "com.microsoft.edgemac.Dev",
        "com.microsoft.edgemac.Canary", "com.brave.Browser", "com.vivaldi.Vivaldi", "company.thebrowser.Browser",
        "com.operasoftware.Opera", "ru.yandex.desktop.yandex-browser",
    ]

    /// A browser starting may be newly installed (no manifest yet) or have lost ours. Its
    /// first start creates its data folder a moment later, so look again shortly after.
    func watchBrowserLaunches() {
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didLaunchApplicationNotification, object: nil, queue: nil) { [weak self] n in
            let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            guard let id = app?.bundleIdentifier, Agent.chromiumBundleIDs.contains(id), let self = self else { return }
            self.work.async { Installer.refreshNativeHostManifests() }
            self.work.asyncAfter(deadline: .now() + 10) { Installer.refreshNativeHostManifests() }
        }
    }

    /// Drops old backups and logs by the retention settings. Backups only grow when Safari
    /// is written and logs rotate as they grow, so this runs then, at start and when the
    /// settings change, never on a timer.
    func autoClean(_ reason: String) {
        let st = Agent.readSettings() ?? [:]
        guard st["autoClean"] as? Bool != false else { return }
        let report = Cleanup.clean(
            backupDays: st["backupDays"] as? Int ?? Cleanup.defaultBackupDays,
            logDays: st["logDays"] as? Int ?? Cleanup.defaultLogDays,
            keepMinBackups: st["backupKeepMin"] as? Int ?? Cleanup.defaultKeepMinBackups)
        kvSet("lastCleanAt", Date().timeIntervalSince1970 * 1000)
        Log.info("cleanup (\(reason)): \(Cleanup.describe(report))")
    }

    /// The app was dragged to the Trash: clean up after ourselves and stop. Watched on the
    /// bundle itself; an upgrade replaces it within seconds, so act only if it is still gone
    /// after a grace period.
    static let appGoneGrace: TimeInterval = 15 * 60
    private var appWatcher: FileWatcher?
    private var appGoneCheck: DispatchWorkItem?

    func watchAppBundle() {
        guard let app = Uninstall.appBundle else { return } // not running from an app bundle
        let w = FileWatcher(url: app, queue: work) { [weak self] in self?.appBundleChanged() }
        if !w.start() { Log.warn("cannot watch \(app.path)") }
        appWatcher = w
        appBundleChanged()
    }

    func appBundleChanged() {
        guard Uninstall.appBundleMissing() else {
            if appGoneCheck != nil { Log.info("app bundle is back; no cleanup") }
            appGoneCheck?.cancel()
            appGoneCheck = nil
            return
        }
        guard appGoneCheck == nil else { return }
        Log.warn("app bundle is missing; cleaning up in \(Int(Agent.appGoneGrace / 60)) minutes unless it comes back")
        let check = DispatchWorkItem { [weak self] in
            guard Uninstall.appBundleMissing() else { self?.appGoneCheck = nil; return }
            Log.info("app bundle is gone; removing what is left and stopping")
            Uninstall.run(trashApp: false)
            exit(0)
        }
        appGoneCheck = check
        work.asyncAfter(deadline: .now() + Agent.appGoneGrace, execute: check)
    }

    // MARK: Safari watcher

    /// Safari is watched by events only: the bookmarks file (FileWatcher), Safari launching
    /// or quitting and the Mac waking (NSWorkspace). Each only prompts `tick`, which compares
    /// for itself. Nothing polls.
    private var fileWatcher: FileWatcher?
    private var safariWatched = false
    private var tickQueued = false

    func startWatcher() {
        let nc = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didLaunchApplicationNotification, NSWorkspace.didTerminateApplicationNotification] {
            nc.addObserver(forName: name, object: nil, queue: nil) { [weak self] n in
                let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                if app?.bundleIdentifier == "com.apple.Safari" { self?.work.async { self?.tick() } }
            }
        }
        // Asleep, nothing here changes; what changes after waking (iCloud, browser sync)
        // arrives as events. One light look covers events lost around sleep: a stat, and a
        // fingerprint only if the file changed. No full scan.
        nc.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: nil) { [weak self] _ in
            Log.info("woke from sleep: looking at Safari once") // shows the notification reaches us
            self?.work.async { self?.ensureSafariWatch(); self?.tick() }
            self?.configureCloud(recover: true)
        }
        work.async { self.ensureSafariWatch(); self.tick() } // the baseline later looks compare with
    }

    /// Starts watching Safari's folder unless it already is. Without Full Disk Access it
    /// cannot be: tried again on wake and whenever a UI asks for status, which is what
    /// happens when the user comes back to the app after granting access (on `work`).
    func ensureSafariWatch() {
        guard !safariWatched else { return }
        let w = fileWatcher ?? FileWatcher(url: safari.url, queue: work) { [weak self] in self?.tickSoon() }
        fileWatcher = w
        safariWatched = w.start()
        if safariWatched { Log.info("watching \(safari.url.path)"); tick() }
        else { Log.warn("cannot watch \(safari.url.deletingLastPathComponent().path) (Full Disk Access?); will try again") }
    }

    /// Development check before trusting the events alone: with BMSYNC_SHADOW_POLL=1 the
    /// agent also looks at Safari every 30 s and logs anything the events did not report.
    /// It never syncs and never updates what `tick` compares with. Off: no timer at all.
    static let shadowInterval: TimeInterval = 30
    private var shadowLogged: String?

    func startShadowPoll() {
        guard ProcessInfo.processInfo.environment["BMSYNC_SHADOW_POLL"] == "1" else { return }
        Log.info("shadow poll on: checking Safari every \(Int(Agent.shadowInterval)) s, logging only")
        let t = DispatchSource.makeTimerSource(queue: work)
        t.schedule(deadline: .now() + Agent.shadowInterval, repeating: Agent.shadowInterval, leeway: .seconds(5))
        t.setEventHandler { [weak self] in self?.shadowCheck() }
        t.resume()
        shadowTimer = t
    }

    /// Returns what was missed, if anything (on `work`).
    @discardableResult
    func shadowCheck() -> String? {
        guard !tickQueued else { return nil } // an event is being handled right now
        var missed: [String] = []
        let running = SafariStore.safariRunning()
        if let last = lastRunning, running != last { missed.append(running ? "Safari launched" : "Safari quit") }
        let st = safari.stat()
        let statChanged: Bool
        switch (st, lastStat) {
        case let (a?, b?): statChanged = a.mtime != b.mtime || a.size != b.size
        case (nil, nil): statChanged = false
        default: statChanged = true
        }
        if statChanged {
            missed.append(safariTreeFingerprint() != lastTreeFP ? "a bookmarks change" : "a metadata-only rewrite")
        }
        guard !missed.isEmpty else { return nil }
        let key = "\(missed) \(st?.mtime ?? 0) \(st?.size ?? 0)"
        guard key != shadowLogged else { return nil } // once per miss
        shadowLogged = key
        let what = missed.joined(separator: ", ")
        Log.warn("shadow: missed \(what) (watched=\(safariWatched))")
        return what
    }

    /// A save is several file events in a row; look once they settle (on `work`).
    func tickSoon() {
        guard !tickQueued else { return }
        tickQueued = true
        work.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            self?.tickQueued = false
            self?.tick()
        }
    }

    func tick() {
        let running = SafariStore.safariRunning()
        if running != lastRunning {
            if lastRunning != nil {
                broadcast(["event": "safari.running", "running": running])
                if !running {
                    scheduleAuto("safari.quit")
                    if kv["cloudWork"] != nil { signalCloud("recovery") }
                }
            }
            lastRunning = running
        }
        let st = safari.stat()
        let changed: Bool
        switch (st, lastStat) {
        case let (a?, b?): changed = a.mtime != b.mtime || a.size != b.size
        case (nil, nil): changed = false
        default: changed = true
        }
        if changed {
            if lastStat != nil || st == nil {
                // Safari and iCloud also rewrite the file for their own metadata; only a
                // change to the bookmarks the engine sees is worth a sync.
                let fp = safariTreeFingerprint()
                if fp == nil || fp != lastTreeFP {
                    broadcast(["event": "safari.changed", "mtime": st?.mtime ?? 0])
                    signalCloud("local")
                    scheduleAuto("safari.changed", bookmarksChanged: true)
                }
                lastTreeFP = fp
            } else {
                // first look after start: the baseline later rewrites are compared with
                lastTreeFP = safariTreeFingerprint()
            }
            lastStat = st
        }
    }

    /// nil when the file cannot be read (then every change counts).
    func safariTreeFingerprint() -> String? {
        guard let r = try? safari.readNormalized() else { return nil }
        return Agent.treeFingerprint(r.tree)
    }

    static func treeFingerprint(_ tree: NormTree) -> String? {
        let enc = JSONEncoder()
        enc.outputFormatting = [.sortedKeys]
        return (try? enc.encode(tree)).map(sha256Hex)
    }
}
