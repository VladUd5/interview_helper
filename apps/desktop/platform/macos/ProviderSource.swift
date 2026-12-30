import CoreMediaIO
import Foundation

final class ReplikaProviderSource: NSObject, CMIOExtensionProviderSource {
    private(set) var provider: CMIOExtensionProvider!
    private let deviceSource: ReplikaDeviceSource

    init(clientQueue: DispatchQueue?) {
        self.deviceSource = ReplikaDeviceSource(localizedName: "HD USB Camera")
        super.init()
        self.provider = CMIOExtensionProvider(source: self, clientQueue: clientQueue)
        try? self.provider.addDevice(self.deviceSource.device)
    }

    var availableProperties: Set<CMIOExtensionProperty> {
        [.providerManufacturer]
    }

    func connect(to client: CMIOExtensionClient) throws {}
    func disconnect(from client: CMIOExtensionClient) {}

    func providerProperties(forProperties properties: Set<CMIOExtensionProperty>) throws -> CMIOExtensionProviderProperties {
        let props = CMIOExtensionProviderProperties(dictionary: [:])
        if properties.contains(.providerManufacturer) {
            props.manufacturer = "Replika"
        }
        return props
    }

    func setProviderProperties(_ providerProperties: CMIOExtensionProviderProperties) throws {}
}
