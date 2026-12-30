#pragma once

#include <windows.h>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <vector>

namespace replika::vcam {

inline constexpr wchar_t kShmName[] = L"Local\\ReplikaVirtualCameraNV12";
inline constexpr uint32_t kShmMagic = 0x52504B56u; // "RPKV"
inline constexpr uint32_t kShmVersion = 1u;
inline constexpr uint32_t kShmPixelFormatNv12 = 1u;
inline constexpr size_t kShmHeaderLen = 40u;

#pragma pack(push, 1)
struct ShmFrameHeader {
  uint32_t magic;
  uint32_t version;
  uint32_t width;
  uint32_t height;
  uint32_t fps;
  uint32_t pixel_format;
  uint64_t frame_seq;
  uint32_t payload_len;
  uint32_t reserved;
};
#pragma pack(pop)

static_assert(sizeof(ShmFrameHeader) == kShmHeaderLen, "RPKV header must be 40 bytes");

inline size_t Nv12Size(uint32_t width, uint32_t height) noexcept {
  const size_t y = static_cast<size_t>(width) * static_cast<size_t>(height);
  return y + (y / 2u);
}

inline size_t Yuy2Size(uint32_t width, uint32_t height) noexcept {
  return static_cast<size_t>(width) * static_cast<size_t>(height) * 2u;
}

/// Converts NV12 semi-planar frame into YUY2 (YUYV 4:2:2 packed) for legacy
/// DirectShow consumers that prefer MEDIASUBTYPE_YUY2 over MEDIASUBTYPE_NV12.
inline bool ConvertNv12ToYuy2(
    const uint8_t* nv12,
    uint32_t width,
    uint32_t height,
    uint8_t* yuy2_out) noexcept {
  if (!nv12 || !yuy2_out || width == 0 || height == 0 || (width & 1u) != 0 || (height & 1u) != 0) {
    return false;
  }
  const size_t w = width;
  const size_t h = height;
  const uint8_t* y_plane = nv12;
  const uint8_t* uv_plane = nv12 + (w * h);

  for (size_t row = 0; row < h; ++row) {
    const uint8_t* y_row = y_plane + row * w;
    const uint8_t* uv_row = uv_plane + (row / 2u) * w;
    uint8_t* dst_row = yuy2_out + row * w * 2u;
    for (size_t col = 0; col < w; col += 2u) {
      const size_t dst = col * 2u;
      dst_row[dst] = y_row[col];
      dst_row[dst + 1] = uv_row[col];
      dst_row[dst + 2] = y_row[col + 1];
      dst_row[dst + 3] = uv_row[col + 1];
    }
  }
  return true;
}

class ShmReader {
 public:
  ShmReader() = default;
  ~ShmReader() { Close(); }

  ShmReader(const ShmReader&) = delete;
  ShmReader& operator=(const ShmReader&) = delete;

  bool EnsureMapped(uint32_t expected_width, uint32_t expected_height) noexcept {
    const size_t required = kShmHeaderLen + Nv12Size(expected_width, expected_height);
    if (view_ && mapped_bytes_ >= required) {
      return true;
    }
    Close();
    mapping_ = ::OpenFileMappingW(FILE_MAP_READ, FALSE, kShmName);
    if (!mapping_) {
      return false;
    }
    void* ptr = ::MapViewOfFile(mapping_, FILE_MAP_READ, 0, 0, required);
    if (!ptr) {
      ::CloseHandle(mapping_);
      mapping_ = nullptr;
      return false;
    }
    view_ = static_cast<const uint8_t*>(ptr);
    mapped_bytes_ = required;
    return true;
  }

  void Close() noexcept {
    if (view_) {
      ::UnmapViewOfFile(view_);
      view_ = nullptr;
    }
    if (mapping_) {
      ::CloseHandle(mapping_);
      mapping_ = nullptr;
    }
    mapped_bytes_ = 0;
  }

  /// Copies the latest tear-free NV12 frame into `out_nv12` using the odd/even seqlock
  /// protocol on `ShmFrameHeader::frame_seq` (odd = writer active, even = committed).
  bool ReadLatestNv12(
      uint32_t width,
      uint32_t height,
      std::vector<uint8_t>& out_nv12,
      uint64_t& out_seq) noexcept {
    if (!EnsureMapped(width, height)) {
      return false;
    }
    const size_t expected_len = Nv12Size(width, height);
    if (kShmHeaderLen + expected_len > mapped_bytes_) {
      return false;
    }
    if (out_nv12.size() != expected_len) {
      out_nv12.resize(expected_len);
    }

    const auto* seq_ptr = reinterpret_cast<const volatile uint64_t*>(view_ + 24u);
    for (int attempt = 0; attempt < 3; ++attempt) {
      const uint64_t seq1 = *seq_ptr;
      std::atomic_thread_fence(std::memory_order_acquire);
      if ((seq1 & 1ull) != 0ull) {
        ::YieldProcessor();
        continue;
      }

      ShmFrameHeader hdr{};
      std::memcpy(&hdr, view_, sizeof(hdr));
      if (hdr.magic != kShmMagic ||
          hdr.version != kShmVersion ||
          hdr.pixel_format != kShmPixelFormatNv12 ||
          hdr.width != width ||
          hdr.height != height ||
          hdr.payload_len != expected_len) {
        return false;
      }

      std::memcpy(out_nv12.data(), view_ + kShmHeaderLen, expected_len);
      std::atomic_thread_fence(std::memory_order_acquire);
      const uint64_t seq2 = *seq_ptr;
      if (seq1 == seq2 && (seq2 & 1ull) == 0ull) {
        out_seq = seq2;
        return true;
      }
    }
    return false;
  }

  /// Generates a clean dark slate NV12 standby frame when Replika desktop is idle.
  static void FillStandbyNv12(uint32_t width, uint32_t height, std::vector<uint8_t>& out_nv12) {
    const size_t y_len = static_cast<size_t>(width) * static_cast<size_t>(height);
    const size_t total = y_len + (y_len / 2u);
    out_nv12.resize(total);
    std::memset(out_nv12.data(), 28, y_len);
    std::memset(out_nv12.data() + y_len, 128, y_len / 2u);
  }

 private:
  HANDLE mapping_ = nullptr;
  const uint8_t* view_ = nullptr;
  size_t mapped_bytes_ = 0;
};

} // namespace replika::vcam
