import Foundation

#if canImport(DeviceActivity)
import DeviceActivity
#endif

#if canImport(AppIntents)
import AppIntents
#endif

#if canImport(ReplayKit) && canImport(Vision)
import CoreMedia
import ReplayKit
import Vision
#endif

// MARK: - Unified Schema Record

public struct ScreenTaskRecord: Codable, Equatable, Sendable {
    public let id: String
    public let task: String
    public let date: String
    public let start_time: String
    public var duration: Int
    public let device: String
    public var updated_at: Int64
}

// MARK: - Shared Normalization & App Group Store

public enum ScreenTaskNormalizer {
    private static let genericTitles: Set<String> = [
        "", "desktop", "program manager", "windows shell experience host",
        "search", "start", "task switching", "lockapp", "screen"
    ]

    public static func isTitleGeneric(_ title: String) -> Bool {
        genericTitles.contains(title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    public static func normalizeTask(app: String = "", title: String = "", ocrText: String = "") -> String {
        let cleanApp = collapseWhitespace(app)
        var cleanTitle = collapseWhitespace(title)

        // Strip leading unread badge counts such as "(3) Inbox"
        if let range = cleanTitle.range(of: #"^\(\d+\+?\)\s+"#, options: .regularExpression) {
            cleanTitle.removeSubrange(range)
        }
        cleanTitle = cleanTitle.trimmingCharacters(in: .whitespacesAndNewlines)

        if isTitleGeneric(cleanTitle), !ocrText.isEmpty {
            let cleanOcr = collapseWhitespace(ocrText)
            if !cleanOcr.isEmpty {
                cleanTitle = cleanOcr
            }
        }

        var task: String
        if !cleanApp.isEmpty, !cleanTitle.isEmpty, !cleanTitle.lowercased().hasPrefix(cleanApp.lowercased()) {
            task = "\(cleanApp): \(cleanTitle)"
        } else {
            task = !cleanTitle.isEmpty ? cleanTitle : (!cleanApp.isEmpty ? cleanApp : "Idle")
        }

        if task.count > 160 {
            let end = task.index(task.startIndex, offsetBy: 157)
            task = "\(task[..<end])..."
        }
        return task
    }

    public static func formatDateLocal(_ date: Date = Date()) -> String {
        dateFormatter.string(from: date)
    }

    public static func formatTimeLocal(_ date: Date = Date()) -> String {
        timeFormatter.string(from: date)
    }

    public static func buildRecordId(device: String = "ios", date: String, startTime: String) -> String {
        "\(device)_\(date)_\(startTime)"
    }

    private static func collapseWhitespace(_ value: String) -> String {
        value.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static let dateFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = .current
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    private static let timeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = .current
        f.dateFormat = "HH:mm:ss"
        return f
    }()
}

public final class ScreenTaskStore {
    public static let shared = ScreenTaskStore()
    public static let appGroupSuite = "group.app.tracker.shared"

    private enum Keys {
        static let queue = "tracker.pending_records"
        static let active = "tracker.active_segment"
        static let endpoint = "tracker.sync_endpoint"
        static let token = "tracker.sync_token"
        static let broadcastOcrEnabled = "tracker.broadcast_ocr_enabled"
    }

    private struct ActiveSegment: Codable {
        let id: String
        let task: String
        let date: String
        let startTime: String
        let startMs: Int64
    }

    private let defaults: UserDefaults
    private let lock = NSLock()
    private let minDurationSec = 2

    public init(suiteName: String = ScreenTaskStore.appGroupSuite) {
        self.defaults = UserDefaults(suiteName: suiteName) ?? .standard
    }

    public var syncEndpoint: String? {
        get { defaults.string(forKey: Keys.endpoint) }
        set { defaults.set(newValue, forKey: Keys.endpoint) }
    }

    public var syncToken: String? {
        get { defaults.string(forKey: Keys.token) }
        set { defaults.set(newValue, forKey: Keys.token) }
    }

    public var isBroadcastOcrEnabled: Bool {
        get { defaults.bool(forKey: Keys.broadcastOcrEnabled) }
        set { defaults.set(newValue, forKey: Keys.broadcastOcrEnabled) }
    }

    @discardableResult
    public func beginOrUpdateSegment(app: String, title: String = "", ocrText: String = "", at now: Date = Date()) -> ScreenTaskRecord? {
        let task = ScreenTaskNormalizer.normalizeTask(app: app, title: title, ocrText: ocrText)
        let date = ScreenTaskNormalizer.formatDateLocal(now)
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)

        lock.lock()
        defer { lock.unlock() }

        if let current = loadActiveLocked() {
            if current.task == task, current.date == date {
                let duration = max(0, Int(((Double(nowMs - current.startMs)) / 1000.0).rounded()))
                return ScreenTaskRecord(
                    id: current.id,
                    task: current.task,
                    date: current.date,
                    start_time: current.startTime,
                    duration: duration,
                    device: "ios",
                    updated_at: nowMs
                )
            }
            _ = finalizeActiveLocked(atMs: nowMs)
        }

        let startTime = ScreenTaskNormalizer.formatTimeLocal(now)
        let next = ActiveSegment(
            id: ScreenTaskNormalizer.buildRecordId(device: "ios", date: date, startTime: startTime),
            task: task,
            date: date,
            startTime: startTime,
            startMs: nowMs
        )
        saveActiveLocked(next)
        return ScreenTaskRecord(
            id: next.id,
            task: next.task,
            date: next.date,
            start_time: next.startTime,
            duration: 0,
            device: "ios",
            updated_at: nowMs
        )
    }

    @discardableResult
    public func closeCurrentSegment(at now: Date = Date()) -> ScreenTaskRecord? {
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        lock.lock()
        defer { lock.unlock() }
        return finalizeActiveLocked(atMs: nowMs)
    }

    public func enqueue(_ record: ScreenTaskRecord) {
        lock.lock()
        defer { lock.unlock() }
        enqueueLocked(record)
    }

    public func pendingRecords() -> [ScreenTaskRecord] {
        lock.lock()
        defer { lock.unlock() }
        return loadQueueLocked()
    }

    public func removeRecords(sentVersions: [String: Int64]) {
        guard !sentVersions.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        let remaining = loadQueueLocked().filter { record in
            guard let sentUpdatedAt = sentVersions[record.id] else { return true }
            return record.updated_at > sentUpdatedAt
        }
        saveQueueLocked(remaining)
    }

    private func finalizeActiveLocked(atMs nowMs: Int64) -> ScreenTaskRecord? {
        guard let current = loadActiveLocked() else { return nil }
        defaults.removeObject(forKey: Keys.active)

        let duration = max(0, Int(((Double(nowMs - current.startMs)) / 1000.0).rounded()))
        guard duration >= minDurationSec else { return nil }

        let record = ScreenTaskRecord(
            id: current.id,
            task: current.task,
            date: current.date,
            start_time: current.startTime,
            duration: duration,
            device: "ios",
            updated_at: nowMs
        )
        enqueueLocked(record)
        return record
    }

    private func enqueueLocked(_ record: ScreenTaskRecord) {
        var queue = loadQueueLocked()
        if let idx = queue.firstIndex(where: { $0.id == record.id }) {
            queue[idx] = record
        } else {
            queue.append(record)
        }
        saveQueueLocked(queue)
    }

    private func loadActiveLocked() -> ActiveSegment? {
        guard let data = defaults.data(forKey: Keys.active) else { return nil }
        return try? JSONDecoder().decode(ActiveSegment.self, from: data)
    }

    private func saveActiveLocked(_ segment: ActiveSegment) {
        if let data = try? JSONEncoder().encode(segment) {
            defaults.set(data, forKey: Keys.active)
        }
    }

    private func loadQueueLocked() -> [ScreenTaskRecord] {
        guard let data = defaults.data(forKey: Keys.queue) else { return [] }
        return (try? JSONDecoder().decode([ScreenTaskRecord].self, from: data)) ?? []
    }

    private func saveQueueLocked(_ records: [ScreenTaskRecord]) {
        if let data = try? JSONEncoder().encode(records) {
            defaults.set(data, forKey: Keys.queue)
        }
    }
}

// MARK: - Path 1: DeviceActivityMonitor (FamilyControls / Screen Time Extension)

#if canImport(DeviceActivity)
@available(iOS 15.0, *)
public final class ScreenActivityMonitor: DeviceActivityMonitor {
    private let store = ScreenTaskStore.shared

    public override func intervalDidStart(for activity: DeviceActivityName) {
        super.intervalDidStart(for: activity)
        store.beginOrUpdateSegment(app: activity.rawValue, title: "Interval Started")
    }

    public override func intervalDidEnd(for activity: DeviceActivityName) {
        super.intervalDidEnd(for: activity)
        store.closeCurrentSegment()
        ScreenTaskUploader.shared.flush()
    }

    public override func eventDidReachThreshold(_ event: DeviceActivityEvent.Name, activity: DeviceActivityName) {
        super.eventDidReachThreshold(event, activity: activity)
        store.beginOrUpdateSegment(app: activity.rawValue, title: event.rawValue)
    }
}
#endif

// MARK: - Path 2A: AppIntent for iOS Shortcuts Automation (No Special Entitlements)

#if canImport(AppIntents)
@available(iOS 16.0, *)
public enum ScreenTransitionEvent: String, AppEnum {
    case opened
    case closed

    public static var typeDisplayRepresentation: TypeDisplayRepresentation {
        "Screen Transition"
    }

    public static var caseDisplayRepresentations: [ScreenTransitionEvent: DisplayRepresentation] {
        [
            .opened: "Opened",
            .closed: "Closed"
        ]
    }
}

@available(iOS 16.0, *)
public struct LogScreenTaskIntent: AppIntent {
    public static var title: LocalizedStringResource = "Log Screen Task"
    public static var description = IntentDescription("Logs app open or close transitions from iOS Shortcuts automations.")
    public static var openAppWhenRun: Bool = false

    @Parameter(title: "App")
    public var app: String

    @Parameter(title: "Window Title")
    public var windowTitle: String?

    @Parameter(title: "Event")
    public var event: ScreenTransitionEvent

    public init() {}

    public func perform() async throws -> some IntentResult {
        let store = ScreenTaskStore.shared
        switch event {
        case .opened:
            store.beginOrUpdateSegment(app: app, title: windowTitle ?? "")
        case .closed:
            store.closeCurrentSegment()
            await ScreenTaskUploader.shared.flushAsync()
        }
        return .result()
    }
}
#endif

// MARK: - Path 2B: Optional Throttled RPBroadcastSampleHandler (1 frame / 10s, Vision .fast)

#if canImport(ReplayKit) && canImport(Vision)
@available(iOS 13.0, *)
open class ScreenBroadcastSampleHandler: RPBroadcastSampleHandler {
    private let store = ScreenTaskStore.shared
    private let ocrQueue = DispatchQueue(label: "app.tracker.broadcast.ocr", qos: .utility)
    private let throttleInterval: TimeInterval = 10.0
    private var lastSampleTimestamp: TimeInterval = 0

    open override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        lastSampleTimestamp = 0
    }

    open override func broadcastFinished() {
        store.closeCurrentSegment()
        ScreenTaskUploader.shared.flush()
    }

    open override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        guard sampleBufferType == .video, store.isBroadcastOcrEnabled else { return }

        let now = Date().timeIntervalSince1970
        guard now - lastSampleTimestamp >= throttleInterval else { return }
        lastSampleTimestamp = now

        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        ocrQueue.async { [weak self] in
            guard let self else { return }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .fast
            request.usesLanguageCorrection = false

            let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, options: [:])
            do {
                try handler.perform([request])
                let lines = (request.results ?? [])
                    .prefix(3)
                    .compactMap { $0.topCandidates(1).first?.string }
                    .joined(separator: " ")
                if !lines.isEmpty {
                    self.store.beginOrUpdateSegment(app: "Screen", title: "", ocrText: lines)
                }
            } catch {
                // Skip failed frame; next throttled frame will retry.
            }
        }
    }
}
#endif

// MARK: - Lightweight URLSession Batch Uploader (/api/logs)

public final class ScreenTaskUploader {
    public static let shared = ScreenTaskUploader()

    private let store: ScreenTaskStore
    private let session: URLSession
    private let lock = NSLock()
    private var isFlushing = false

    private struct BatchPayload: Encodable {
        let records: [ScreenTaskRecord]
    }

    public init(store: ScreenTaskStore = .shared, session: URLSession = .shared) {
        self.store = store
        self.session = session
    }

    public func flush(completion: ((Bool) -> Void)? = nil) {
        guard let url = resolveLogsURL() else {
            completion?(false)
            return
        }

        let records = store.pendingRecords()
        guard !records.isEmpty else {
            completion?(true)
            return
        }

        lock.lock()
        if isFlushing {
            lock.unlock()
            completion?(false)
            return
        }
        isFlushing = true
        lock.unlock()

        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        if let token = store.syncToken, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        guard let body = try? JSONEncoder().encode(BatchPayload(records: records)) else {
            finishFlush()
            completion?(false)
            return
        }
        request.httpBody = body

        let sentVersions = Dictionary(records.map { ($0.id, $0.updated_at) }, uniquingKeysWith: { _, rhs in rhs })
        session.dataTask(with: request) { [weak self] _, response, error in
            defer { self?.finishFlush() }
            guard error == nil,
                  let http = response as? HTTPURLResponse,
                  (200...299).contains(http.statusCode) else {
                completion?(false)
                return
            }
            self?.store.removeRecords(sentVersions: sentVersions)
            completion?(true)
        }.resume()
    }

    public func flushAsync() async -> Bool {
        await withCheckedContinuation { continuation in
            flush { success in
                continuation.resume(returning: success)
            }
        }
    }

    private func finishFlush() {
        lock.lock()
        isFlushing = false
        lock.unlock()
    }

    private func resolveLogsURL() -> URL? {
        guard let raw = store.syncEndpoint?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else {
            return nil
        }
        let clean = raw.hasSuffix("/") ? String(raw.dropLast()) : raw
        let target = clean.hasSuffix("/api/logs") ? clean : "\(clean)/api/logs"
        return URL(string: target)
    }
}
