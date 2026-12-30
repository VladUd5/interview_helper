import CoreMedia
import CoreMediaIO
import CoreVideo
import Foundation

final class ReplikaStreamSource: NSObject, CMIOExtensionStreamSource {
    private(set) var stream: CMIOExtensionStream!
    let width: Int
    let height: Int
    let fps: Int32

    private let streamFormat: CMIOExtensionStreamFormat
    private let shmReader = ShmReader()
    private var timer: DispatchSourceTimer?
    private let timerQueue = DispatchQueue(label: "local.replika.desktop.camera.stream", qos: .userInteractive)
    private var streamingClients = 0
    private var bufferPool: CVPixelBufferPool?
    private var formatDescription: CMFormatDescription?

    init(localizedName: String, streamID: UUID, width: Int = 1280, height: Int = 720, fps: Int32 = 30) {
        self.width = width
        self.height = height
        self.fps = fps

        var desc: CMFormatDescription?
        CMVideoFormatDescriptionCreate(
            allocator: kCFAllocatorDefault,
            codecType: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            width: Int32(width),
            height: Int32(height),
            extensions: nil,
            formatDescriptionOut: &desc
        )
        self.formatDescription = desc
        self.streamFormat = CMIOExtensionStreamFormat(
            formatDescription: desc!,
            maxFrameDuration: CMTime(value: 1, timescale: fps),
            minFrameDuration: CMTime(value: 1, timescale: fps),
            validFrameDurations: nil
        )
        super.init()

        let attrs: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            kCVPixelBufferWidthKey as String: width,
            kCVPixelBufferHeightKey as String: height,
            kCVPixelBufferIOSurfacePropertiesKey as String: [:],
        ]
        CVPixelBufferPoolCreate(kCFAllocatorDefault, nil, attrs as CFDictionary, &bufferPool)
        self.stream = CMIOExtensionStream(
            localizedName: localizedName,
            streamID: streamID,
            direction: .source,
            clockType: .hostTime,
            source: self
        )
    }

    var formats: [CMIOExtensionStreamFormat] { [streamFormat] }
    var availableProperties: Set<CMIOExtensionProperty> { [.streamActiveFormatIndex, .streamFrameDuration] }

    func streamProperties(forProperties properties: Set<CMIOExtensionProperty>) throws -> CMIOExtensionStreamProperties {
        let props = CMIOExtensionStreamProperties(dictionary: [:])
        if properties.contains(.streamActiveFormatIndex) {
            props.activeFormatIndex = 0
        }
        if properties.contains(.streamFrameDuration) {
            props.frameDuration = CMTime(value: 1, timescale: fps)
        }
        return props
    }

    func setStreamProperties(_ streamProperties: CMIOExtensionStreamProperties) throws {}

    func authorizedToStartStream(for client: CMIOExtensionClient) -> Bool { true }

    func startStream() throws {
        timerQueue.async { [weak self] in
            guard let self else { return }
            self.streamingClients += 1
            guard self.timer == nil else { return }

            let t = DispatchSource.makeTimerSource(queue: self.timerQueue)
            t.schedule(deadline: .now(), repeating: .microseconds(1_000_000 / Int(self.fps)))
            t.setEventHandler { [weak self] in
                self?.emitFrame()
            }
            self.timer = t
            t.resume()
        }
    }

    func stopStream() throws {
        timerQueue.async { [weak self] in
            guard let self else { return }
            self.streamingClients = max(0, self.streamingClients - 1)
            if self.streamingClients == 0 {
                self.timer?.cancel()
                self.timer = nil
                self.shmReader.closeMapping()
            }
        }
    }

    private func emitFrame() {
        guard let pool = bufferPool, let fmtDesc = formatDescription else { return }
        var pixelBuffer: CVPixelBuffer?
        guard CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &pixelBuffer) == kCVReturnSuccess,
              let pb = pixelBuffer else {
            return
        }

        shmReader.copyLatestFrame(into: pb, width: width, height: height)

        let now = CMClockGetTime(CMClockGetHostTimeClock())
        var timing = CMSampleTimingInfo(
            duration: CMTime(value: 1, timescale: fps),
            presentationTimeStamp: now,
            decodeTimeStamp: .invalid
        )
        var sampleBuffer: CMSampleBuffer?
        guard CMSampleBufferCreateForImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pb,
            dataReady: true,
            makeDataReadyCallback: nil,
            refcon: nil,
            formatDescription: fmtDesc,
            sampleTiming: &timing,
            sampleBufferOut: &sampleBuffer
        ) == noErr, let sb = sampleBuffer else {
            return
        }

        stream.send(
            sb,
            discontinuity: [],
            hostTimeInNanoseconds: UInt64(CMTimeGetSeconds(now) * 1_000_000_000.0)
        )
    }
}
