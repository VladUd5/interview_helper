#![allow(dead_code)]

use super::yuv_buffer_size;

pub const SHM_MAGIC: u32 = 0x5250_4B56; // "RPKV"
pub const SHM_VERSION: u32 = 1;
pub const SHM_PIXEL_FORMAT_NV12: u32 = 1;
/// 40-byte little-endian header:
/// - 0..4:   magic (`0x5250_4B56`, "RPKV")
/// - 4..8:   version (`1`)
/// - 8..12:  width
/// - 12..16: height
/// - 16..20: fps
/// - 20..24: pixel_format (`1` = NV12)
/// - 24..32: frame_seq (`u64` seqlock: odd = write in progress, even = stable frame)
/// - 32..36: payload_len (`u32`)
/// - 36..40: reserved (`0`)
pub const SHM_HEADER_LEN: usize = 40;
pub const SHM_FRAME_SEQ_OFFSET: usize = 24;

/// Advances an even seqlock counter into `(in_progress_odd, committed_even)`.
pub fn next_seqlock_pair(current_even: u64) -> (u64, u64) {
    let base = current_even & !1u64;
    (base.wrapping_add(1), base.wrapping_add(2))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ShmFrameHeader {
    pub magic: u32,
    pub version: u32,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub pixel_format: u32,
    pub frame_seq: u64,
    pub payload_len: u32,
    pub reserved: u32,
}

impl ShmFrameHeader {
    pub fn new_nv12(width: u32, height: u32, fps: u32, frame_seq: u64, payload_len: u32) -> Self {
        Self {
            magic: SHM_MAGIC,
            version: SHM_VERSION,
            width,
            height,
            fps,
            pixel_format: SHM_PIXEL_FORMAT_NV12,
            frame_seq,
            payload_len,
            reserved: 0,
        }
    }

    pub fn encode(&self) -> [u8; SHM_HEADER_LEN] {
        let mut out = [0u8; SHM_HEADER_LEN];
        out[0..4].copy_from_slice(&self.magic.to_le_bytes());
        out[4..8].copy_from_slice(&self.version.to_le_bytes());
        out[8..12].copy_from_slice(&self.width.to_le_bytes());
        out[12..16].copy_from_slice(&self.height.to_le_bytes());
        out[16..20].copy_from_slice(&self.fps.to_le_bytes());
        out[20..24].copy_from_slice(&self.pixel_format.to_le_bytes());
        out[24..32].copy_from_slice(&self.frame_seq.to_le_bytes());
        out[32..36].copy_from_slice(&self.payload_len.to_le_bytes());
        out[36..40].copy_from_slice(&self.reserved.to_le_bytes());
        out
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() < SHM_HEADER_LEN {
            return Err("Заголовок RPKV слишком короткий.".into());
        }
        let magic = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        if magic != SHM_MAGIC {
            return Err("Некорректный magic заголовка RPKV.".into());
        }
        let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        if version != SHM_VERSION {
            return Err("Неподдерживаемая версия заголовка RPKV.".into());
        }
        let width = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
        let height = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
        let fps = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let pixel_format = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        let frame_seq = u64::from_le_bytes([
            bytes[24], bytes[25], bytes[26], bytes[27], bytes[28], bytes[29], bytes[30], bytes[31],
        ]);
        let payload_len = u32::from_le_bytes([bytes[32], bytes[33], bytes[34], bytes[35]]);
        let reserved = u32::from_le_bytes([bytes[36], bytes[37], bytes[38], bytes[39]]);

        if width == 0 || height == 0 || width % 2 != 0 || height % 2 != 0 {
            return Err("Некорректные размеры кадра в заголовке RPKV.".into());
        }
        if pixel_format != SHM_PIXEL_FORMAT_NV12 {
            return Err("Неподдерживаемый формат пикселей в заголовке RPKV.".into());
        }
        let expected_len = crate::camera::checked_yuv_buffer_size(width, height)
            .ok_or_else(|| "Переполнение размера кадра в заголовке RPKV.".to_owned())?;
        if payload_len as usize != expected_len {
            return Err("Размер полезной нагрузки RPKV не соответствует NV12.".into());
        }

        Ok(Self {
            magic,
            version,
            width,
            height,
            fps,
            pixel_format,
            frame_seq,
            payload_len,
            reserved,
        })
    }
}

pub fn total_shm_size(width: u32, height: u32) -> usize {
    SHM_HEADER_LEN + yuv_buffer_size(width, height)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_and_decodes_rpkv_header_roundtrip() {
        let payload_len = yuv_buffer_size(1280, 720) as u32;
        let header = ShmFrameHeader::new_nv12(1280, 720, 30, 42, payload_len);
        let raw = header.encode();
        assert_eq!(raw.len(), SHM_HEADER_LEN);
        assert_eq!(&raw[0..4], &SHM_MAGIC.to_le_bytes());
        assert_eq!(ShmFrameHeader::decode(&raw).expect("valid header"), header);
        assert_eq!(total_shm_size(1280, 720), SHM_HEADER_LEN + payload_len as usize);
        assert_eq!(next_seqlock_pair(0), (1, 2));
        assert_eq!(next_seqlock_pair(2), (3, 4));
        assert_eq!(next_seqlock_pair(5), (5, 6));
    }

    #[test]
    fn rejects_invalid_rpkv_headers() {
        assert!(ShmFrameHeader::decode(&[0u8; 16]).is_err());

        let payload_len = yuv_buffer_size(640, 360) as u32;
        let valid = ShmFrameHeader::new_nv12(640, 360, 30, 1, payload_len);

        let mut bad_magic = valid.encode();
        bad_magic[0] ^= 0xFF;
        assert!(ShmFrameHeader::decode(&bad_magic).is_err());

        let mut bad_version = valid.encode();
        bad_version[4..8].copy_from_slice(&99u32.to_le_bytes());
        assert!(ShmFrameHeader::decode(&bad_version).is_err());

        let mut bad_format = valid.encode();
        bad_format[20..24].copy_from_slice(&2u32.to_le_bytes());
        assert!(ShmFrameHeader::decode(&bad_format).is_err());

        let mut bad_dims = valid.encode();
        bad_dims[8..12].copy_from_slice(&641u32.to_le_bytes());
        assert!(ShmFrameHeader::decode(&bad_dims).is_err());

        let mut bad_len = valid.encode();
        bad_len[32..36].copy_from_slice(&(payload_len - 1).to_le_bytes());
        assert!(ShmFrameHeader::decode(&bad_len).is_err());

        let mut overflow_dims = valid.encode();
        overflow_dims[8..12].copy_from_slice(&0xFFFF_FFFEu32.to_le_bytes());
        overflow_dims[12..16].copy_from_slice(&0xFFFF_FFFEu32.to_le_bytes());
        assert!(ShmFrameHeader::decode(&overflow_dims).is_err());
    }
}
