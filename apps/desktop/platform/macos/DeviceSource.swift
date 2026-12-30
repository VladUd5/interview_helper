import CoreMediaIO
import Foundation

final class ReplikaDeviceSource: NSObject, CMIOExtensionDeviceSource {
    private(set) var device: CMIOExtensionDevice!
    private let streamSource: ReplikaStreamSource

    init(localizedName: String = "HD USB Camera") {
        let deviceID = UUID(uuidString: "A78D2E14-9A0C-435B-B19F-64C3F0E8A101")!
        let streamID = UUID(uuidString: "A78D2E14-9A0C-435B-B19F-64C3F0E8A102")!
        self.streamSource = ReplikaStreamSource(localizedName: "Replika Video Stream", streamID: streamID)
        super.init()

        self.device = CMIOExtensionDevice(
            localizedName: localizedName,
            deviceID: deviceID,
            legacyDeviceID: nil,
            source: self
        )
        try? self.device.addStream(self.streamSource.stream)
    }

    var availableProperties: Set<CMIOExtensionProperty> {
        [.deviceTransportType, .deviceModel]
    }

    func deviceProperties(forProperties properties: Set<CMIOExtensionProperty>) throws -> CMIOExtensionDeviceProperties {
        let props = CMIOExtensionDeviceProperties(dictionary: [:])
        if properties.contains(.deviceTransportType) {
            props.transportType = kIOAudioDeviceTransportTypeVirtual
        }
        if properties.contains(.deviceModel) {
            props.model = "HD USB Camera"
        }
        return props
    }

    func setDeviceProperties(_ deviceProperties: CMIOExtensionDeviceProperties) throws {}
}
