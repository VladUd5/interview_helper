import CoreVideo
import Darwin
import Foundation

/// Reads NV12 frames published by `apps/desktop/src/camera/macos.rs`
/// using the 40-byte little-endian `RPKV` header with odd/even `frame_seq` seqlock.
final class ShmReader {
    static let shmMagic: UInt32 = 0x5250_4B56 // "RPKV"
    static let shmVersion: UInt32 = 1
    static let shmPixelFormatNv12: UInt32 = 1
    static let headerLength = 40
    static let frameSeqOffset = 24
    static let shmFileName = "replika-vcam-nv12.shm"
    static let appGroupId = "group.local.replika.desktop"

    private var fd: Int32 = -1
    private var mappedPtr: UnsafeMutableRawPointer?
    private var mappedSize: Int = 0
    private var scratchNv12: [UInt8] = []
    private let shmPath: String

    init(shmPath: String? = nil) {
        if let explicit = shmPath, !explicit.isEmpty {
            self.shmPath = explicit
        } else if let envPath = ProcessInfo.processInfo.environment["REPLIKA_MACOS_SHM_PATH"], !envPath.isEmpty {
            self.shmPath = envPath
        } else if let groupURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: Self.appGroupId) {
            self.shmPath = groupURL.appendingPathComponent(Self.shmFileName).path
        } else {
            let tmp = ProcessInfo.processInfo.environment["TMPDIR"] ?? "/tmp"
            self.shmPath = (tmp as NSString).appendingPathComponent(Self.shmFileName)
        }
    }

    deinit {
        closeMapping()
    }

    func closeMapping() {
        if let ptr = mappedPtr, mappedSize > 0 {
            munmap(ptr, mappedSize)
        }
        mappedPtr = nil
        mappedSize = 0
        if fd >= 0 {
            close(fd)
            fd = -1
        }
    }

    private func ensureMapped(width: Int, height: Int) -> Bool {
        let payloadLen = width * height * 3 / 2
        let required = Self.headerLength + payloadLen
        if mappedPtr != nil && mappedSize >= required {
            return true
        }
        closeMapping()

        let descriptor = open(shmPath, O_RDONLY)
        guard descriptor >= 0 else { return false }

        var st = stat()
        guard fstat(descriptor, &st) == 0, Int(st.st_size) >= required else {
            close(descriptor)
            return false
        }

        let ptr = mmap(nil, required, PROT_READ, MAP_SHARED, descriptor, 0)
        guard ptr != MAP_FAILED else {
            close(descriptor)
            return false
        }
        fd = descriptor
        mappedPtr = ptr
        mappedSize = required
        return true
    }

    /// Populates a `kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange` (NV12) pixel buffer.
    /// Returns `true` if a live frame was copied, or `false` if standby fill was written.
    @discardableResult
    func copyLatestFrame(into pixelBuffer: CVPixelBuffer, width: Int, height: Int) -> Bool {
        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }

        guard let yDst = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0),
              let uvDst = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 1) else {
            return false
        }
        let yDstStride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
        let uvDstStride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 1)
        let yPlaneBytes = width * height
        let payloadLen = yPlaneBytes + (yPlaneBytes / 2)

        if ensureMapped(width: width, height: height), let base = mappedPtr {
            if scratchNv12.count != payloadLen {
                scratchNv12 = [UInt8](repeating: 0, count: payloadLen)
            }
            for _ in 0..<3 {
                let seq1 = base.loadUnaligned(fromByteOffset: Self.frameSeqOffset, as: UInt64.self).littleEndian
                OSMemoryBarrier()
                if (seq1 & 1) != 0 {
                    sched_yield()
                    continue
                }

                let magic = base.loadUnaligned(fromByteOffset: 0, as: UInt32.self).littleEndian
                let version = base.loadUnaligned(fromByteOffset: 4, as: UInt32.self).littleEndian
                let hdrW = Int(base.loadUnaligned(fromByteOffset: 8, as: UInt32.self).littleEndian)
                let hdrH = Int(base.loadUnaligned(fromByteOffset: 12, as: UInt32.self).littleEndian)
                let fmt = base.loadUnaligned(fromByteOffset: 20, as: UInt32.self).littleEndian
                let len = Int(base.loadUnaligned(fromByteOffset: 32, as: UInt32.self).littleEndian)

                guard magic == Self.shmMagic,
                      version == Self.shmVersion,
                      fmt == Self.shmPixelFormatNv12,
                      hdrW == width,
                      hdrH == height,
                      len == payloadLen else {
                    break
                }

                let payload = base.advanced(by: Self.headerLength)
                scratchNv12.withUnsafeMutableBytes { dstBuf in
                    if let dstBase = dstBuf.baseAddress {
                        memcpy(dstBase, payload, payloadLen)
                    }
                }
                OSMemoryBarrier()
                let seq2 = base.loadUnaligned(fromByteOffset: Self.frameSeqOffset, as: UInt64.self).littleEndian
                if seq1 == seq2 && (seq2 & 1) == 0 {
                    scratchNv12.withUnsafeBytes { srcBuf in
                        guard let srcBase = srcBuf.baseAddress else { return }
                        for row in 0..<height {
                            memcpy(yDst.advanced(by: row * yDstStride), srcBase.advanced(by: row * width), width)
                        }
                        let uvSrc = srcBase.advanced(by: yPlaneBytes)
                        for row in 0..<(height / 2) {
                            memcpy(uvDst.advanced(by: row * uvDstStride), uvSrc.advanced(by: row * width), width)
                        }
                    }
                    return true
                }
            }
        }

        // Standby slate frame when desktop app is not streaming.
        for row in 0..<height {
            memset(yDst.advanced(by: row * yDstStride), 28, width)
        }
        for row in 0..<(height / 2) {
            memset(uvDst.advanced(by: row * uvDstStride), 128, width)
        }
        return false
    }
}
