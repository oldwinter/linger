import Foundation
import LingerCoreBridge
import LingerDomain
import Network

/// Native iOS LAN `_linger._tcp.local.` discovery using Apple `Network.NWBrowser`
/// (works on physical iPhones without Apple's restricted multicast UDP entitlement).
@MainActor
@Observable
public final class BonjourHostBrowser {
    public private(set) var discoveredHosts: [DiscoveredHostDTO] = []
    public private(set) var isBrowsing: Bool = false

    private var browser: NWBrowser?
    private var resolvedByKey: [String: DiscoveredHostDTO] = [:]
    private var pendingConnections: [String: NWConnection] = [:]
    private let queue = DispatchQueue(label: "dev.oldwinter.lingerx.bonjour", qos: .utility)

    public init() {}

    public func start() {
        guard browser == nil else { return }
        let descriptor = NWBrowser.Descriptor.bonjourWithTXTRecord(
            type: BonjourTXTRecordParser.serviceType,
            domain: BonjourTXTRecordParser.serviceDomain
        )
        let params = NWParameters()
        params.includePeerToPeer = true
        let nextBrowser = NWBrowser(for: descriptor, using: params)

        nextBrowser.stateUpdateHandler = { [weak self] state in
            Task { @MainActor [weak self] in
                guard let self else { return }
                switch state {
                case .ready:
                    self.isBrowsing = true
                case .failed, .cancelled:
                    self.isBrowsing = false
                default:
                    break
                }
            }
        }

        nextBrowser.browseResultsChangedHandler = { [weak self] results, _ in
            Task { @MainActor [weak self] in
                self?.handleBrowseResults(results)
            }
        }

        browser = nextBrowser
        nextBrowser.start(queue: queue)
    }

    public func stop() {
        browser?.cancel()
        browser = nil
        isBrowsing = false
        for conn in pendingConnections.values {
            conn.cancel()
        }
        pendingConnections.removeAll()
    }

    private func handleBrowseResults(_ results: Set<NWBrowser.Result>) {
        var activeKeys: Set<String> = []
        for result in results {
            guard case let .service(name, type, domain, _) = result.endpoint else { continue }
            let instanceName = "\(name).\(type).\(domain)"
            activeKeys.insert(instanceName)

            var txtMap: [String: String] = [:]
            if case let .bonjour(record) = result.metadata {
                for (key, entry) in record.dictionary {
                    txtMap[key] = entry
                }
            }

            // If we already resolved an IP/host for this instance, refresh TXT metadata immediately.
            if let existing = resolvedByKey[instanceName],
               let refreshed = BonjourTXTRecordParser.parseDiscoveredHost(
                   instanceName: instanceName,
                   resolvedHost: existing.host,
                   port: existing.port,
                   txtRecords: txtMap,
                   nowISO: ISO8601DateFormatter().string(from: Date())
               )
            {
                resolvedByKey[instanceName] = refreshed
                publishSorted()
                continue
            }

            resolveEndpoint(result.endpoint, instanceName: instanceName, txtMap: txtMap)
        }

        let stale = Set(resolvedByKey.keys).subtracting(activeKeys)
        for key in stale {
            resolvedByKey.removeValue(forKey: key)
            pendingConnections[key]?.cancel()
            pendingConnections.removeValue(forKey: key)
        }
        publishSorted()
    }

    private func resolveEndpoint(_ endpoint: NWEndpoint, instanceName: String, txtMap: [String: String]) {
        guard pendingConnections[instanceName] == nil else { return }
        let connection = NWConnection(to: endpoint, using: .tcp)
        pendingConnections[instanceName] = connection

        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                let resolvedEndpoint = connection.currentPath?.remoteEndpoint
                connection.cancel()
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.pendingConnections.removeValue(forKey: instanceName)
                    guard case let .hostPort(host, port) = resolvedEndpoint else { return }
                    let hostStr = Self.cleanHostString(host)
                    let portInt = Int(port.rawValue)
                    if let dto = BonjourTXTRecordParser.parseDiscoveredHost(
                        instanceName: instanceName,
                        resolvedHost: hostStr,
                        port: portInt,
                        txtRecords: txtMap,
                        nowISO: ISO8601DateFormatter().string(from: Date())
                    ) {
                        self.resolvedByKey[instanceName] = dto
                        self.publishSorted()
                    }
                }
            case .failed, .cancelled:
                Task { @MainActor [weak self] in
                    self?.pendingConnections.removeValue(forKey: instanceName)
                }
            default:
                break
            }
        }
        connection.start(queue: queue)
    }

    private func publishSorted() {
        discoveredHosts = resolvedByKey.values.sorted { lhs, rhs in
            if lhs.name != rhs.name {
                return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }
            return lhs.hostId < rhs.hostId
        }
    }

    private static func cleanHostString(_ host: NWEndpoint.Host) -> String {
        switch host {
        case .ipv4(let addr):
            let raw = "\(addr)"
            return raw.split(separator: "%").first.map(String.init) ?? raw
        case .ipv6(let addr):
            let raw = "\(addr)"
            return raw.split(separator: "%").first.map(String.init) ?? raw
        case .name(let name, _):
            return name
        @unknown default:
            return ""
        }
    }
}
