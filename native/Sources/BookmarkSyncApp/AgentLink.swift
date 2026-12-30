import AppKit
import AgentCore

/// The app's connection to the sync agent: one Unix-socket connection, newline-delimited
/// JSON, same protocol the browser extensions use. Reconnects on its own; when the resident
/// service is off, AgentSupervisor starts a temporary agent for as long as the app runs.
@MainActor
final class AgentLink: ObservableObject {
    static let shared = AgentLink()

    @Published private(set) var connected = false
    @Published private(set) var status: AgentStatus?
    @Published private(set) var pending: PendingInfo?
    @Published private(set) var offlineEndpoints: [OfflineEndpoint] = []
    @Published var settings = EngineSettings()
    @Published private(set) var settingsLoaded = false
    @Published private(set) var lastError: String?
    /// Why there is no agent, when that needs the user. Kept apart from lastError, which any
    /// failed call overwrites, and cleared only by a connection or a new attempt.
    @Published private(set) var connectionProblem: String?
    @Published private(set) var busy: String?
    /// Clears itself after a while, so an old "done" does not hide the last sync time.
    @Published private(set) var lastMessage: String? { didSet { expireMessage() } }
    private var messageExpiry: Task<Void, Never>?
    /// The login item's state. Each read asks another process, so it is read off the main
    /// thread (refreshResident) and views use these copies.
    @Published private(set) var resident = false
    @Published private(set) var residentNeedsApproval = false
    /// Switching the resident service: the step it is on, or why it stopped.
    enum ResidentSwitch: Equatable {
        case idle
        case working(String)
        case failed(String, needsApproval: Bool)
    }
    @Published private(set) var residentSwitch = ResidentSwitch.idle
    /// What the user asked for, shown by the toggle until the switch is over.
    @Published private(set) var residentTarget: Bool?
    private var switchStartedAt = Date.distantFuture
    /// Set once the service has been switched: the next connection completes the switch.
    private var awaitingAgent = false
    var switchingAgent: Bool { if case .working = residentSwitch { return true } else { return false } }
    /// Which operation residentSwitch is about: the one running, or the one that failed.
    enum AgentOperation { case switchResident, restart }
    @Published private(set) var operation: AgentOperation?
    private var retryOperation: (() -> Void)?
    /// A restart is done once an agent other than this one answers.
    private var restartFromPid: Int?
    @Published var tab: AppTab = .sync
    /// False while the window is closed (the app lives on in the menu bar): the
    /// embedded web UI is then torn down instead of living on in the background.
    @Published var uiVisible = true
    @Published private(set) var lastRunAt: Date?
    @Published private(set) var storage: StorageStats?
    /// Bumped when the interface language changes, so the embedded web UI reloads.
    @Published private(set) var langToken = 0

    private var fd: Int32 = -1
    private var seq = 0
    private let replies = PendingReplies(queue: .main)
    /// Writes only; the read loop gets a thread of its own so it cannot block them.
    private let io = DispatchQueue(label: "bmsync.app.link.write")
    private var connecting = false
    private var connectedAt = Date.distantPast
    private var failures = 0
    private var retryTask: Task<Void, Never>?
    private var socketWatcher: FileWatcher?
    /// One-shot waits after failed attempts; after the last one, only events reconnect.
    private static let retrySteps: [Double] = [1, 3, 10, 30, 60, 60, 60, 60]
    /// The socket file appears at bind(), a moment before the agent listens: a connect
    /// refused right after the socket event is tried again a few times (about 3 s in all).
    /// These do not count as failures, so the socket appearing always reconnects.
    private static let settleWaits: [Double] = [0.05, 0.1, 0.2, 0.4, 0.8, 1.6]
    private var settling = false
    private struct EventSink {
        weak var owner: AnyObject?
        let fn: ([String: Any]) -> Void
    }
    private var eventSinks: [EventSink] = []
    private var refreshQueued = false

    var endpoints: [EndpointInfo] { status?.endpoints ?? [] }

    // MARK: connection
    //
    // Event-driven: an attempt is made at start, when the connection drops, when the agent's
    // socket appears (it binds a fresh one on every start), when the app becomes active, and
    // once after each failed attempt with a growing wait. Nothing runs while connected.

    func start() {
        try? Paths.ensureDir(Paths.support)
        let w = FileWatcher(url: Paths.socket, queue: DispatchQueue(label: "bmsync.app.socket-watch")) { [weak self] in
            Task { @MainActor in self?.socketAppeared() }
        }
        if !w.start() { Log.warn("cannot watch \(Paths.support.path); reconnecting on retries only") }
        socketWatcher = w
        // also when coming back from System Settings, where the login item may have changed
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.connect(); self?.refreshResident() }
        }
        refreshResident()
        connect()
    }

    func connect() {
        guard !connected, !connecting else { return }
        connecting = true
        retryTask?.cancel()
        retryTask = nil
        Task.detached(priority: .utility) { [weak self] in
            // may start or nudge the agent and wait for it: never on the main thread
            let problem = AgentSupervisor.shared.ensureRunning()
            let c = connectUnix(Paths.socket.path)
            await self?.finishConnect(c, problem)
        }
    }

    private func finishConnect(_ c: Int32?, _ problem: String?) {
        connecting = false
        guard let c = c else {
            if let problem = problem { report(problem) }
            retryLater()
            return
        }
        attach(c)
    }

    /// The agent (re)bound its socket, or something else changed in its folder.
    private func socketAppeared(attempt n: Int = 0) {
        guard !connected else { settling = false; return }
        if n == 0 { guard !settling else { return }; settling = true }
        Task.detached(priority: .utility) { [weak self] in
            let c = connectUnix(Paths.socket.path)
            await self?.finishSettle(c, attempt: n)
        }
    }

    private func finishSettle(_ c: Int32?, attempt n: Int) {
        if let c = c { settling = false; attach(c); return }
        guard n < AgentLink.settleWaits.count, !connected else { settling = false; return }
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(AgentLink.settleWaits[n] * 1_000_000_000))
            self?.socketAppeared(attempt: n + 1)
        }
    }

    private func attach(_ c: Int32) {
        if connected { close(c); return }
        retryTask?.cancel()
        retryTask = nil
        fd = c
        connected = true
        connectedAt = Date()
        lastError = nil
        connectionProblem = nil
        if awaitingAgent { if operationDone() { finishSwitch() } }
        else if case .failed = residentSwitch { residentSwitch = .idle; operation = nil } // it works after all
        emit(["event": "agent.connected"])
        Thread.detachNewThread { [weak self] in
            let reader = LineReader(fd: c)
            while let line = reader.next() {
                guard let msg = try? JSON.object(line) else { continue }
                Task { @MainActor in self?.receive(msg) }
            }
            Task { @MainActor in self?.dropped(c) }
        }
        refresh()
    }

    private func report(_ problem: String) {
        guard problem != connectionProblem else { return }
        connectionProblem = problem
        emit(["event": "agent.disconnected"]) // the web UI shows it too
    }

    private func retryLater() {
        guard failures < AgentLink.retrySteps.count else {
            if connectionProblem == nil { report(t("后台服务无法启动；打开主窗口或重启后台服务后会再试")) }
            return
        }
        let wait = AgentLink.retrySteps[failures]
        failures += 1
        retryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.connect()
        }
    }

    /// `c`: the connection whose reader ended; a late reader of an older one is ignored.
    private func dropped(_ c: Int32? = nil) {
        if let c = c, c != fd { return }
        guard connected || fd >= 0 else { return }
        if fd >= 0 { close(fd); fd = -1 }
        connected = false
        status = nil
        emit(["event": "agent.disconnected"])
        replies.failAll(AgentError("disconnected", t("与后台服务的连接断开")))
        // a connection that lasted is a restart: try at once; one that died young backs off
        if Date().timeIntervalSince(connectedAt) > 30 { failures = 0; connect() } else { retryLater() }
    }

    private func receive(_ msg: [String: Any]) {
        if let id = msg["id"] as? Int {
            let e = msg["error"] as? [String: Any]
            replies.resolve(id, msg["ok"] as? Bool == true ? .success(msg["result"])
                : .failure(AgentError(e?["code"] as? String ?? "error", e?["message"] as? String ?? t("后台服务返回错误"))))
            return
        }
        guard let ev = msg["event"] as? String else { return }
        emit(msg)
        switch ev {
        case "endpoints.changed", "autoRun", "settings.changed": refresh()
        case "pending": pending = decode(msg["pending"]) ?? pending
        default: break
        }
    }

    // MARK: requests

    func send(_ type: String, _ params: [String: Any] = [:], _ completion: ((Result<Any?, AgentError>) -> Void)? = nil) {
        guard connected, fd >= 0 else { completion?(.failure(AgentError("offline", connectionProblem ?? t("后台服务未运行")))); return }
        seq += 1
        let id = seq
        var req: [String: Any] = ["id": id, "type": type]
        if !params.isEmpty { req.merge(params) { a, _ in a } }
        guard let data = try? JSON.data(req) else { completion?(.failure(AgentError("encode", t("请求无法编码")))); return }
        // an agent that hangs without dropping the connection must not leave callers waiting forever
        replies.add(id, timeout: PendingReplies.timeout(for: type),
                    timedOut: AgentError("timeout", t("后台服务没有响应（{what}）", ["what": type])), completion ?? { _ in })
        let out = data + Data([0x0A])
        let c = fd
        io.async { _ = writeAll(c, out) }
    }

    func engine(_ method: String, _ params: [String: Any] = [:], _ completion: ((Result<Any?, AgentError>) -> Void)? = nil) {
        send("engine.\(method)", ["params": params], completion)
    }

    /// async/await wrappers used by the web UI bridge.
    func call(_ type: String, _ params: [String: Any] = [:]) async throws -> Any? {
        try await withCheckedThrowingContinuation { cont in
            send(type, params) { r in
                switch r {
                case .success(let v): cont.resume(returning: v)
                case .failure(let e): cont.resume(throwing: e)
                }
            }
        }
    }

    func engineCall(_ method: String, _ params: [String: Any] = [:]) async throws -> Any? {
        try await call("engine.\(method)", ["params": params])
    }

    /// Anything that wants raw agent events (the embedded web UI does).
    /// Sinks go away with their owner (a web view torn down and built again).
    func addEventSink(owner: AnyObject, _ sink: @escaping ([String: Any]) -> Void) {
        eventSinks.removeAll { $0.owner == nil }
        eventSinks.append(EventSink(owner: owner, fn: sink))
    }

    private func emit(_ event: [String: Any]) {
        eventSinks.removeAll { $0.owner == nil }
        for sink in eventSinks { sink.fn(event) }
    }

    func decode<T: Decodable>(_ value: Any?) -> T? {
        guard let v = value else { return nil }
        return try? JSON.decode(T.self, from: v)
    }

    // MARK: state

    /// Coalesces bursts (an agent event plus the web page's own status load) into one round.
    func refresh() {
        guard !refreshQueued else { return }
        refreshQueued = true
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard let self = self else { return }
            self.refreshQueued = false
            self.refreshNow()
        }
    }

    private func refreshNow() {
        send("hello") { [weak self] r in
            Task { @MainActor in
                guard let self = self else { return }
                switch r {
                case .success(let v):
                    self.status = self.decode(v)
                    self.lastError = nil
                    if self.awaitingAgent && self.operationDone() { self.finishSwitch() }
                case .failure(let e):
                    self.lastError = e.message
                }
            }
        }
        refreshResident()
        engine("settings") { [weak self] r in
            Task { @MainActor in
                guard let self = self, case .success(let v) = r, let s: EngineSettings = self.decode(v) else { return }
                self.settings = s
                self.settingsLoaded = true
                self.applyLanguage(s.language)
            }
        }
        engine("pending") { [weak self] r in
            Task { @MainActor in
                guard let self = self, case .success(let v) = r else { return }
                self.pending = self.decode(v)
            }
        }
        engine("offlineEndpoints") { [weak self] r in
            Task { @MainActor in
                guard let self = self, case .success(let v) = r else { return }
                self.offlineEndpoints = self.decode(v) ?? []
            }
        }
        refreshStorage()
        engine("lastRun") { [weak self] r in
            Task { @MainActor in
                guard let self = self, case .success(let v) = r,
                      let ms = (v as? [String: Any])?["at"] as? Double else { return }
                self.lastRunAt = Date(timeIntervalSince1970: ms / 1000)
            }
        }
    }

    /// Saves a settings patch (the engine deep-merges `endpoints`) and applies the result locally.
    private var saveSeq = 0

    func save(_ patch: [String: Any], note: String? = nil) {
        saveSeq += 1
        let mine = saveSeq
        let before = settings
        // Shown at once: controls read their value back from `settings`, so waiting for the
        // reply would make a toggle jump back and lose the second of two quick stepper clicks.
        if let base = try? JSON.value(settings) as? [String: Any],
           let applied: EngineSettings = decode(JSON.merging(base, patch)) { settings = applied }
        engine("saveSettings", ["patch": patch]) { [weak self] r in
            Task { @MainActor in
                guard let self = self else { return }
                switch r {
                case .success(let v):
                    // an older reply would show a value a later save already changed
                    if mine == self.saveSeq, let s: EngineSettings = self.decode(v) {
                        self.settings = s
                        self.applyLanguage(s.language)
                    }
                    if let note = note { self.lastMessage = note }
                case .failure(let e):
                    self.lastError = t("保存设置失败：{msg}", ["msg": e.message])
                    if mine == self.saveSeq { self.settings = before } // what was actually kept
                    self.refresh()
                }
            }
        }
    }

    /// Drops an offline endpoint's pairing and settings; no bookmark is touched.
    func forgetEndpoint(_ ep: OfflineEndpoint) {
        engine("forgetEndpoint", ["id": ep.id]) { [weak self] r in
            Task { @MainActor in
                guard let self = self else { return }
                switch r {
                case .success: self.lastMessage = t("已移除「{name}」的同步记录", ["name": ep.name])
                case .failure(let e) where e.code == "endpointOnline": self.lastError = t("「{name}」现在连着，不能移除", ["name": ep.name])
                case .failure(let e): self.lastError = t("移除失败：{msg}", ["msg": e.message])
                }
                self.refresh()
            }
        }
    }

    func setEndpoint(_ id: String, _ patch: [String: Any]) {
        save(["endpoints": [id: patch]])
    }

    // MARK: actions

    /// Asked for while the agent was being replaced: runs once the new one is there.
    private var syncAfterSwitch = false

    func syncNow() {
        guard settings.localEnabled != false else { lastMessage = t("本机同步已关闭"); return }
        guard busy == nil else { return }
        if !connected && switchingAgent {
            syncAfterSwitch = true
            busy = t("等待后台服务…")
            return
        }
        busy = t("正在扫描…")
        engine("scan") { [weak self] r in
            Task { @MainActor in
                guard let self = self else { return }
                switch r {
                case .failure(let e):
                    self.busy = nil
                    self.lastError = e.message
                case .success(let v):
                    guard let o = v as? [String: Any], let scanId = o["scanId"] as? String else {
                        self.busy = nil
                        self.lastError = t("扫描没有返回结果")
                        return
                    }
                    let items = (o["items"] as? [[String: Any]]) ?? []
                    if items.isEmpty {
                        self.busy = nil
                        self.lastMessage = t("两端已经一致，没有需要同步的项目")
                        self.refresh()
                        return
                    }
                    self.busy = t("正在同步 {n} 项…", ["n": items.count])
                    self.engine("run", ["scanId": scanId]) { rr in
                        Task { @MainActor in
                            self.busy = nil
                            switch rr {
                            case .success(let rv):
                                let res = rv as? [String: Any]
                                let remaining = res?["remaining"] as? Int ?? 0
                                self.lastMessage = remaining > 0 ? t("已同步，还有 {n} 项需要你确认", ["n": remaining]) : t("同步完成")
                            case .failure(let e):
                                self.lastError = e.message
                            }
                            self.refresh()
                        }
                    }
                }
            }
        }
    }

    func resetState(_ done: @escaping (String) -> Void) {
        send("state.reset") { r in
            Task { @MainActor in
                switch r {
                case .success: done(t("同步状态已重置，下次扫描会走首次同步流程"))
                case .failure(let e): done(t("重置失败：{msg}", ["msg": e.message]))
                }
            }
        }
    }

    func reveal(_ what: String) { send("reveal", ["what": what]) }

    // MARK: storage

    func refreshStorage() {
        send("storage.stats") { [weak self] r in
            Task { @MainActor in
                guard let self = self, case .success(let v) = r else { return }
                self.storage = self.decode(v)
            }
        }
    }

    /// dryRun first to show what would go; then again for real.
    func clean(_ what: String, dryRun: Bool, _ done: @escaping (CleanReport?) -> Void) {
        send("storage.clean", ["what": what, "dryRun": dryRun]) { [weak self] r in
            Task { @MainActor in
                guard let self = self else { return }
                switch r {
                case .success(let v):
                    let rep: CleanReport? = self.decode(v)
                    if !dryRun { self.refreshStorage() }
                    done(rep)
                case .failure(let e):
                    self.lastError = e.message
                    done(nil)
                }
            }
        }
    }

    func clearHistory(_ done: @escaping (Bool) -> Void) {
        engine("clearHistory") { r in
            Task { @MainActor in
                if case .failure(let e) = r { self.lastError = e.message; done(false) } else { done(true) }
            }
        }
    }

    func clearMessages() { lastMessage = nil; lastError = nil }

    private func expireMessage() {
        messageExpiry?.cancel()
        guard lastMessage != nil else { return }
        messageExpiry = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard !Task.isCancelled else { return }
            self?.lastMessage = nil
        }
    }

    func note(_ text: String) { lastMessage = text }

    /// Switches the interface language (settings value: system | zh | en).
    private func applyLanguage(_ setting: String?) {
        let before = I18n.lang
        if I18n.use(setting) != before { langToken += 1 }
    }

    // MARK: resident service

    func refreshResident() {
        Task.detached(priority: .utility) { [weak self] in
            let on = Installer.residentEnabled, approval = Installer.residentNeedsApproval
            await self?.setResidentState(on, approval)
        }
    }

    private func setResidentState(_ on: Bool, _ approval: Bool) {
        resident = on
        residentNeedsApproval = approval
    }

    /// Switches the resident service, reporting each step (residentSwitch) instead of the
    /// pages going grey while the agent is replaced. Done when an agent of the new kind is
    /// connected; failed with the reason and what to do about it otherwise.
    func setResident(_ on: Bool) {
        guard !switchingAgent else { return }
        operation = .switchResident
        retryOperation = { [weak self] in self?.setResident(on) }
        restartFromPid = nil
        residentTarget = on
        switchStartedAt = Date()
        awaitingAgent = false
        AgentSupervisor.shared.forgetOutage()
        lastError = nil
        connectionProblem = nil
        residentSwitch = .working(on ? t("正在停止临时服务…") : t("正在注销常驻服务…"))
        // registering, launchctl and stopping the temporary agent all block for a while
        Task.detached(priority: .userInitiated) { [weak self] in
            AgentSupervisor.shared.beginResidentChange(on: on)
            if on {
                AgentSupervisor.shared.stopTemporary()
                await self?.step(t("正在注册常驻服务…"))
            }
            let outcome: Result<String, Error>
            do { outcome = .success(try Installer.setResident(on)) } catch { outcome = .failure(error) }
            AgentSupervisor.shared.endResidentChange()
            if !on, case .success = outcome {
                await self?.step(t("正在启动临时服务…"))
                AgentSupervisor.shared.ensureRunning()
            }
            let enabled = Installer.residentEnabled, approval = Installer.residentNeedsApproval
            await self?.residentChanged(on, outcome, enabled, approval)
        }
    }

    func retryResidentSwitch() { retryOperation?() }

    private func step(_ text: String) {
        if switchingAgent { residentSwitch = .working(text) }
    }

    private func residentChanged(_ on: Bool, _ outcome: Result<String, Error>, _ enabled: Bool, _ approval: Bool) {
        setResidentState(enabled, approval)
        if case .failure(let e) = outcome {
            Log.warn("switching the resident service \(on ? "on" : "off") failed: \(e)")
            return failSwitch(t("切换失败：{msg}", ["msg": (e as? AgentError)?.message ?? e.localizedDescription]))
        }
        if on && approval { return failSwitch(t("等待批准：在登录项设置里打开 BookmarkSync"), needsApproval: true) }
        if on { step(t("正在等待后台服务启动…")) }
        awaitNewAgent()
    }

    /// The new agent connecting (operationDone) completes the operation; 30 s without fails it.
    private func awaitNewAgent() {
        if operationDone() { return finishSwitch() }
        awaitingAgent = true
        connect() // attempts while the service was switching did nothing
        let started = switchStartedAt
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 30_000_000_000)
            guard let self = self, self.awaitingAgent, self.switchStartedAt == started else { return }
            self.failSwitch(t("后台服务没有启动，详情见日志"))
        }
    }

    private func operationDone() -> Bool {
        guard connected, connectedAt > switchStartedAt else { return false }
        guard let old = restartFromPid else { return true }
        return status.map { $0.agentPid != old } ?? false // known once hello answers
    }

    private func finishSwitch() {
        awaitingAgent = false
        residentTarget = nil
        restartFromPid = nil
        operation = nil
        residentSwitch = .idle
        refresh()
        if syncAfterSwitch { syncAfterSwitch = false; busy = nil; syncNow() }
    }

    private func failSwitch(_ why: String, needsApproval: Bool = false) {
        awaitingAgent = false
        residentTarget = nil
        restartFromPid = nil
        residentSwitch = .failed(why, needsApproval: needsApproval)
        if syncAfterSwitch { syncAfterSwitch = false; busy = nil }
    }

    /// The resident service's line under its toggle: the step, the failure, or what it does.
    var residentNote: (text: String, warning: Bool)? {
        if operation == .restart { return residentNeedsApproval ? (t("等待批准：在登录项设置里打开 BookmarkSync"), true) : nil }
        switch residentSwitch {
        case .working(let s): return (s, false)
        case .failed(let s, _): return (s, true)
        case .idle: return residentNeedsApproval ? (t("等待批准：在登录项设置里打开 BookmarkSync"), true) : nil
        }
    }

    /// The restart's line next to its button: the step or the failure.
    var restartNote: (text: String, warning: Bool)? {
        guard operation == .restart else { return nil }
        switch residentSwitch {
        case .working(let s): return (s, false)
        case .failed(let s, _): return (s, true)
        case .idle: return nil
        }
    }

    static func openLoginItems() {
        if let u = URL(string: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension") { NSWorkspace.shared.open(u) }
    }

    /// Restarts whichever agent is running, so it picks up a changed Safari path. One at a
    /// time, shown like a switch: each restart kills the agent, and restarts in a row would
    /// kill the one just starting until launchd throttles the service.
    func restartAgent() {
        guard !switchingAgent else { return }
        operation = .restart
        retryOperation = { [weak self] in self?.restartAgent() }
        restartFromPid = status?.agentPid ?? -1
        residentTarget = nil
        switchStartedAt = Date()
        awaitingAgent = false
        AgentSupervisor.shared.forgetOutage()
        failures = 0
        lastError = nil
        connectionProblem = nil
        residentSwitch = .working(t("正在重启后台服务…"))
        Task.detached(priority: .userInitiated) { [weak self] in
            if Installer.residentEnabled { Installer.kickstartResident() }
            else { AgentSupervisor.shared.restartTemporary() }
            await self?.awaitNewAgent()
        }
    }
}
