import CoreMediaIO
import Foundation

let providerSource = ReplikaProviderSource(clientQueue: nil)
CMIOExtensionProvider.startService(provider: providerSource.provider)
CFRunLoopRun()
