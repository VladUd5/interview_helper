#![allow(dead_code)]

//! Cross-platform audio DSP pipeline for Replika Desktop.
//!
//! Converts arbitrary platform capture formats (S16LE or F32LE, 1..N channels,
//! any sample rate) into clean 16 kHz mono PCM S16LE 20 ms frames (640 bytes)
//! with DC/rumble removal, anti-aliased resampling, soft limiting, live
//! metering (RMS + peak + 8-band spectrum), and a bounded ring buffer.

use std::collections::VecDeque;
use std::f32::consts::PI;

/// Target output sample rate required by the speech pipeline (16 kHz).
pub const TARGET_SAMPLE_RATE: u32 = 16_000;
/// Samples per 20 ms frame at 16 kHz.
pub const FRAME_SAMPLES: usize = 320;
/// Bytes per 20 ms PCM S16LE mono frame (320 * 2 = 640 bytes).
pub const FRAME_BYTES: usize = FRAME_SAMPLES * 2;
/// Samples per ~50 ms level/spectrum update window at 16 kHz.
pub const LEVEL_WINDOW_SAMPLES: usize = 800;
/// Number of frequency bands emitted for UI waveform/spectrum rendering.
pub const NUM_SPECTRUM_BANDS: usize = 8;
/// Ring buffer capacity in 20 ms frames (90 * 20 ms = 1.8 s).
pub const RING_BUFFER_FRAMES: usize = 90;
/// High-pass cutoff frequency in Hz to remove DC offset and low-frequency hum.
pub const HIGH_PASS_CUTOFF_HZ: f32 = 80.0;

/// Center frequencies (Hz) for the 8-band Goertzel analyzer at 16 kHz.
const BAND_FREQUENCIES_HZ: [f32; NUM_SPECTRUM_BANDS] = [
    120.0, 250.0, 500.0, 900.0, 1500.0, 2400.0, 3800.0, 6000.0,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SampleFormat {
    I16Le,
    F32Le,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InputFormat {
    pub sample_rate: u32,
    pub channels: u16,
    pub sample_format: SampleFormat,
}

impl InputFormat {
    pub const PCM_16K_MONO: Self = Self {
        sample_rate: TARGET_SAMPLE_RATE,
        channels: 1,
        sample_format: SampleFormat::I16Le,
    };

    pub const PCM_48K_STEREO: Self = Self {
        sample_rate: 48_000,
        channels: 2,
        sample_format: SampleFormat::I16Le,
    };

    pub fn bytes_per_sample(self) -> usize {
        match self.sample_format {
            SampleFormat::I16Le => 2,
            SampleFormat::F32Le => 4,
        }
    }

    pub fn bytes_per_frame(self) -> usize {
        self.bytes_per_sample() * usize::from(self.channels.max(1))
    }
}

/// Live audio level snapshot computed every ~50 ms.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LevelSnapshot {
    pub rms: f32,
    pub peak: f32,
    pub bands: [f32; NUM_SPECTRUM_BANDS],
}

/// Fixed-capacity ring buffer of 20 ms PCM S16LE frames (~1.8 s).
/// Drops the oldest frame on overflow so latency stays bounded.
pub struct PcmRingBuffer {
    frames: VecDeque<[u8; FRAME_BYTES]>,
    capacity: usize,
    dropped: u64,
}

impl PcmRingBuffer {
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self {
            frames: VecDeque::with_capacity(cap),
            capacity: cap,
            dropped: 0,
        }
    }

    pub fn with_default_capacity() -> Self {
        Self::new(RING_BUFFER_FRAMES)
    }

    pub fn push(&mut self, frame: [u8; FRAME_BYTES]) {
        if self.frames.len() >= self.capacity {
            self.frames.pop_front();
            self.dropped = self.dropped.saturating_add(1);
        }
        self.frames.push_back(frame);
    }

    pub fn pop(&mut self) -> Option<[u8; FRAME_BYTES]> {
        self.frames.pop_front()
    }

    pub fn len(&self) -> usize {
        self.frames.len()
    }

    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }

    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    pub fn clear(&mut self) {
        self.frames.clear();
    }
}

/// 1st-order high-pass filter (DC + hum removal) at ~80 Hz.
struct HighPassFilter {
    alpha: f32,
    prev_x: f32,
    prev_y: f32,
}

impl HighPassFilter {
    fn new(sample_rate: f32, cutoff_hz: f32) -> Self {
        let dt = 1.0 / sample_rate.max(1.0);
        let rc = 1.0 / (2.0 * PI * cutoff_hz.max(1.0));
        let alpha = rc / (rc + dt);
        Self {
            alpha,
            prev_x: 0.0,
            prev_y: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = self.alpha * (self.prev_y + x - self.prev_x);
        self.prev_x = x;
        self.prev_y = y;
        y
    }

    fn reset(&mut self) {
        self.prev_x = 0.0;
        self.prev_y = 0.0;
    }
}

/// Simple 1-pole low-pass anti-aliasing filter used before downsampling.
struct LowPassFilter {
    alpha: f32,
    y: f32,
}

impl LowPassFilter {
    fn new(sample_rate: f32, cutoff_hz: f32) -> Self {
        let dt = 1.0 / sample_rate.max(1.0);
        let rc = 1.0 / (2.0 * PI * cutoff_hz.max(1.0));
        let alpha = dt / (rc + dt);
        Self { alpha, y: 0.0 }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        self.y += self.alpha * (x - self.y);
        self.y
    }

    fn reset(&mut self) {
        self.y = 0.0;
    }
}

/// Stateful linear-interpolating resampler with anti-aliasing LPF when downsampling.
struct Resampler {
    in_rate: u32,
    out_rate: u32,
    step: f64,
    phase: f64,
    prev_sample: f32,
    has_prev: bool,
    anti_alias: Option<LowPassFilter>,
}

impl Resampler {
    fn new(in_rate: u32, out_rate: u32) -> Self {
        let in_rate = in_rate.max(8_000);
        let out_rate = out_rate.max(8_000);
        let step = f64::from(in_rate) / f64::from(out_rate);
        let anti_alias = if in_rate > out_rate {
            // Cut off at 0.45 * out_rate (7.2 kHz for 16 kHz output) to suppress aliasing.
            Some(LowPassFilter::new(in_rate as f32, (out_rate as f32) * 0.45))
        } else {
            None
        };
        Self {
            in_rate,
            out_rate,
            step,
            phase: 0.0,
            prev_sample: 0.0,
            has_prev: false,
            anti_alias,
        }
    }

    fn push_sample(&mut self, raw: f32, mut emit: impl FnMut(f32)) {
        if self.in_rate == self.out_rate {
            emit(raw);
            return;
        }
        let sample = match self.anti_alias.as_mut() {
            Some(lpf) => lpf.process(raw),
            None => raw,
        };
        if !self.has_prev {
            self.prev_sample = sample;
            self.has_prev = true;
            return;
        }
        while self.phase < 1.0 {
            let frac = self.phase as f32;
            let interpolated = self.prev_sample + (sample - self.prev_sample) * frac;
            emit(interpolated);
            self.phase += self.step;
        }
        self.phase -= 1.0;
        self.prev_sample = sample;
    }

    fn reset(&mut self) {
        self.phase = 0.0;
        self.prev_sample = 0.0;
        self.has_prev = false;
        if let Some(lpf) = self.anti_alias.as_mut() {
            lpf.reset();
        }
    }
}

/// Soft peak limiter: linear below `threshold`, smooth `tanh` knee above it.
#[inline]
pub fn soft_limit(sample: f32) -> f32 {
    const THRESHOLD: f32 = 0.85;
    const HEADROOM: f32 = 1.0 - THRESHOLD;
    if !sample.is_finite() {
        return 0.0;
    }
    let abs = sample.abs();
    if abs <= THRESHOLD {
        sample
    } else {
        let excess = (abs - THRESHOLD) / HEADROOM;
        let limited = THRESHOLD + HEADROOM * excess.tanh();
        limited.copysign(sample).clamp(-0.9999, 0.9999)
    }
}

/// Goertzel 8-band spectrum + RMS/peak meter over `LEVEL_WINDOW_SAMPLES` (~50 ms).
struct LevelMeter {
    coeffs: [f32; NUM_SPECTRUM_BANDS],
    s1: [f32; NUM_SPECTRUM_BANDS],
    s2: [f32; NUM_SPECTRUM_BANDS],
    sum_sq: f64,
    peak: f32,
    count: usize,
}

impl LevelMeter {
    fn new(sample_rate: u32) -> Self {
        let sr = sample_rate as f32;
        let mut coeffs = [0.0f32; NUM_SPECTRUM_BANDS];
        for (i, &freq) in BAND_FREQUENCIES_HZ.iter().enumerate() {
            let omega = 2.0 * PI * (freq / sr);
            coeffs[i] = 2.0 * omega.cos();
        }
        Self {
            coeffs,
            s1: [0.0; NUM_SPECTRUM_BANDS],
            s2: [0.0; NUM_SPECTRUM_BANDS],
            sum_sq: 0.0,
            peak: 0.0,
            count: 0,
        }
    }

    #[inline]
    fn push(&mut self, sample: f32) -> Option<LevelSnapshot> {
        let abs = sample.abs();
        if abs > self.peak {
            self.peak = abs;
        }
        self.sum_sq += f64::from(sample) * f64::from(sample);
        for i in 0..NUM_SPECTRUM_BANDS {
            let s0 = sample + self.coeffs[i] * self.s1[i] - self.s2[i];
            self.s2[i] = self.s1[i];
            self.s1[i] = s0;
        }
        self.count += 1;
        if self.count < LEVEL_WINDOW_SAMPLES {
            return None;
        }

        let n = self.count as f32;
        let rms = ((self.sum_sq / f64::from(n)).sqrt() as f32).clamp(0.0, 1.0);
        let peak = self.peak.clamp(0.0, 1.0);
        let mut bands = [0.0f32; NUM_SPECTRUM_BANDS];
        for i in 0..NUM_SPECTRUM_BANDS {
            let power = self.s1[i] * self.s1[i] + self.s2[i] * self.s2[i]
                - self.coeffs[i] * self.s1[i] * self.s2[i];
            let magnitude = (power.max(0.0).sqrt() * 2.0) / n;
            // Gentle log-like compression for visual responsiveness.
            bands[i] = (magnitude * 4.0).clamp(0.0, 1.0);
        }

        self.reset();
        Some(LevelSnapshot { rms, peak, bands })
    }

    fn reset(&mut self) {
        self.s1 = [0.0; NUM_SPECTRUM_BANDS];
        self.s2 = [0.0; NUM_SPECTRUM_BANDS];
        self.sum_sq = 0.0;
        self.peak = 0.0;
        self.count = 0;
    }
}

/// Complete stateful DSP pipeline: raw bytes -> 640-byte 16 kHz mono S16LE frames + ~50 ms levels.
pub struct DspPipeline {
    input: InputFormat,
    resampler: Resampler,
    high_pass: HighPassFilter,
    meter: LevelMeter,
    leftover_bytes: Vec<u8>,
    frame_buf: [u8; FRAME_BYTES],
    frame_samples_used: usize,
}

impl DspPipeline {
    pub fn new(input: InputFormat) -> Self {
        Self {
            input,
            resampler: Resampler::new(input.sample_rate, TARGET_SAMPLE_RATE),
            high_pass: HighPassFilter::new(TARGET_SAMPLE_RATE as f32, HIGH_PASS_CUTOFF_HZ),
            meter: LevelMeter::new(TARGET_SAMPLE_RATE),
            leftover_bytes: Vec::with_capacity(input.bytes_per_frame()),
            frame_buf: [0u8; FRAME_BYTES],
            frame_samples_used: 0,
        }
    }

    pub fn reconfigure(&mut self, input: InputFormat) {
        if self.input == input {
            return;
        }
        *self = Self::new(input);
    }

    pub fn reset(&mut self) {
        self.resampler.reset();
        self.high_pass.reset();
        self.meter.reset();
        self.leftover_bytes.clear();
        self.frame_samples_used = 0;
    }

    /// Processes an arbitrary slice of raw interleaved PCM bytes from the platform capture backend.
    /// Emits exact 640-byte 20 ms frames via `on_frame` and ~50 ms level snapshots via `on_level`.
    pub fn process_bytes(
        &mut self,
        raw: &[u8],
        mut on_frame: impl FnMut([u8; FRAME_BYTES]),
        mut on_level: impl FnMut(LevelSnapshot),
    ) {
        let frame_stride = self.input.bytes_per_frame();
        if frame_stride == 0 || raw.is_empty() {
            return;
        }

        let channels = usize::from(self.input.channels.max(1));
        let inv_channels = 1.0 / (channels as f32);
        let format = self.input.sample_format;

        // If we have leftover partial frame bytes from the previous chunk, complete one frame first.
        let mut slice = raw;
        if !self.leftover_bytes.is_empty() {
            let needed = frame_stride - self.leftover_bytes.len();
            if slice.len() < needed {
                self.leftover_bytes.extend_from_slice(slice);
                return;
            }
            self.leftover_bytes.extend_from_slice(&slice[..needed]);
            let mono = downmix_frame(&self.leftover_bytes, channels, inv_channels, format);
            self.leftover_bytes.clear();
            self.push_mono_input(mono, &mut on_frame, &mut on_level);
            slice = &slice[needed..];
        }

        let complete_len = (slice.len() / frame_stride) * frame_stride;
        for chunk in slice[..complete_len].chunks_exact(frame_stride) {
            let mono = downmix_frame(chunk, channels, inv_channels, format);
            self.push_mono_input(mono, &mut on_frame, &mut on_level);
        }

        if complete_len < slice.len() {
            self.leftover_bytes.extend_from_slice(&slice[complete_len..]);
        }
    }

    fn push_mono_input(
        &mut self,
        mono: f32,
        on_frame: &mut impl FnMut([u8; FRAME_BYTES]),
        on_level: &mut impl FnMut(LevelSnapshot),
    ) {
        let high_pass = &mut self.high_pass;
        let meter = &mut self.meter;
        let frame_buf = &mut self.frame_buf;
        let frame_samples_used = &mut self.frame_samples_used;

        self.resampler.push_sample(mono, |resampled| {
            let filtered = high_pass.process(resampled);
            let limited = soft_limit(filtered);

            if let Some(level) = meter.push(limited) {
                on_level(level);
            }

            let quantized = (limited * 32767.0).round().clamp(-32768.0, 32767.0) as i16;
            let bytes = quantized.to_le_bytes();
            let offset = *frame_samples_used * 2;
            frame_buf[offset] = bytes[0];
            frame_buf[offset + 1] = bytes[1];
            *frame_samples_used += 1;

            if *frame_samples_used == FRAME_SAMPLES {
                on_frame(*frame_buf);
                *frame_samples_used = 0;
            }
        });
    }
}

#[inline]
fn downmix_frame(frame: &[u8], channels: usize, inv_channels: f32, format: SampleFormat) -> f32 {
    let mut acc = 0.0f32;
    match format {
        SampleFormat::I16Le => {
            for ch in 0..channels {
                let i = ch * 2;
                let s = i16::from_le_bytes([frame[i], frame[i + 1]]);
                acc += f32::from(s) / 32768.0;
            }
        }
        SampleFormat::F32Le => {
            for ch in 0..channels {
                let i = ch * 4;
                let s = f32::from_le_bytes([frame[i], frame[i + 1], frame[i + 2], frame[i + 3]]);
                if s.is_finite() {
                    acc += s;
                }
            }
        }
    }
    acc * inv_channels
}

/// Converts a 20 ms 16 kHz mono S16LE frame (640 bytes) into normalized `[-1.0, 1.0]` `f32` samples.
#[inline]
pub fn pcm_frame_to_f32(pcm: &[u8; FRAME_BYTES], out: &mut [f32; FRAME_SAMPLES]) {
    for (i, sample) in out.iter_mut().enumerate() {
        let s = i16::from_le_bytes([pcm[i * 2], pcm[i * 2 + 1]]);
        *sample = f32::from(s) / 32768.0;
    }
}

/// Converts normalized `f32` samples back into a 20 ms 16 kHz mono S16LE frame (640 bytes) with soft limiting.
#[inline]
pub fn f32_to_pcm_frame(samples: &[f32; FRAME_SAMPLES], out: &mut [u8; FRAME_BYTES]) {
    for (i, &s) in samples.iter().enumerate() {
        let limited = soft_limit(s);
        let q = (limited * 32767.0).round().clamp(-32768.0, 32767.0) as i16;
        let b = q.to_le_bytes();
        out[i * 2] = b[0];
        out[i * 2 + 1] = b[1];
    }
}

/// Number of adaptive FIR taps in `AcousticEchoCanceller` (256 @ 16 kHz = 16 ms room response window).
pub const AEC_FILTER_LEN: usize = 256;
/// Maximum bulk acoustic + OS buffer delay tracked between `System` and `Microphone` (300 ms @ 16 kHz).
pub const AEC_MAX_DELAY_SAMPLES: usize = 4_800;
const AEC_HISTORY_BASE: usize = AEC_MAX_DELAY_SAMPLES + AEC_FILTER_LEN;
const AEC_HISTORY_LEN: usize = AEC_HISTORY_BASE + FRAME_SAMPLES;
const AEC_LAG_STEP: usize = 16; // 1 ms coarse correlation grid
const AEC_NUM_LAGS: usize = (AEC_MAX_DELAY_SAMPLES / AEC_LAG_STEP) + 1;

/// Lightweight pure-Rust acoustic echo canceller for desktop speaker-to-microphone bleed:
/// - Coarse delay estimator (0..300 ms) aligning a 256-tap adaptive NLMS filter
/// - Two-pass prior prediction + rollback guard protecting filter weights during double-talk
/// - Soft energy-based residual echo attenuation with fast double-talk attack recovery
pub struct AcousticEchoCanceller {
    far_history: Vec<f32>,
    weights: Vec<f32>,
    weight_backup: Vec<f32>,
    lag_scores: Vec<f32>,
    tap_offset: usize,
    smoothed_gain: f32,
}

impl Default for AcousticEchoCanceller {
    fn default() -> Self {
        Self::new()
    }
}

impl AcousticEchoCanceller {
    pub fn new() -> Self {
        Self {
            far_history: vec![0.0; AEC_HISTORY_LEN],
            weights: vec![0.0; AEC_FILTER_LEN],
            weight_backup: vec![0.0; AEC_FILTER_LEN],
            lag_scores: vec![0.0; AEC_NUM_LAGS],
            tap_offset: 0,
            smoothed_gain: 1.0,
        }
    }

    pub fn reset(&mut self) {
        self.far_history.fill(0.0);
        self.weights.fill(0.0);
        self.weight_backup.fill(0.0);
        self.lag_scores.fill(0.0);
        self.tap_offset = 0;
        self.smoothed_gain = 1.0;
    }

    /// Advances the far-end reference history by one 20 ms frame without modifying microphone audio
    /// (used for bounded thread-jitter catch-up so sample alignment stays locked).
    pub fn push_far_end_f32(&mut self, far: &[f32; FRAME_SAMPLES]) {
        self.far_history.copy_within(FRAME_SAMPLES..AEC_HISTORY_LEN, 0);
        self.far_history[AEC_HISTORY_BASE..AEC_HISTORY_LEN].copy_from_slice(far);
    }

    pub fn push_far_end_pcm(&mut self, far_pcm: &[u8; FRAME_BYTES]) {
        let mut far = [0.0f32; FRAME_SAMPLES];
        pcm_frame_to_f32(far_pcm, &mut far);
        self.push_far_end_f32(&far);
    }

    /// Processes one 20 ms 16 kHz mono PCM S16LE microphone frame against the latest far-end frame.
    pub fn process_frame_pcm(&mut self, mic_pcm: &mut [u8; FRAME_BYTES], far_pcm: &[u8; FRAME_BYTES]) {
        let mut near = [0.0f32; FRAME_SAMPLES];
        let mut far = [0.0f32; FRAME_SAMPLES];
        pcm_frame_to_f32(mic_pcm, &mut near);
        pcm_frame_to_f32(far_pcm, &mut far);
        if self.process_frame_f32(&mut near, &far) {
            f32_to_pcm_frame(&near, mic_pcm);
        }
    }

    /// Processes one 20 ms `f32` microphone frame in place against `far`.
    /// Returns `true` if `near` was modified, or `false` if far-end was silent (passthrough).
    pub fn process_frame_f32(&mut self, near: &mut [f32; FRAME_SAMPLES], far: &[f32; FRAME_SAMPLES]) -> bool {
        const SILENCE_RMS: f32 = 1.5e-4;
        const NLMS_MU: f32 = 0.55;
        const NLMS_EPS: f32 = 1.0e-3;
        const NLMS_LEAK: f32 = 0.99995;

        self.push_far_end_f32(far);

        // Check if far-end history across the entire delay span is silent.
        let mut far_span_sq = 0.0f32;
        for &x in &self.far_history[AEC_FILTER_LEN..AEC_HISTORY_LEN] {
            far_span_sq += x * x;
        }
        let far_span_rms = (far_span_sq / ((AEC_HISTORY_LEN - AEC_FILTER_LEN) as f32)).sqrt();
        if far_span_rms < SILENCE_RMS {
            if self.smoothed_gain >= 0.999 {
                self.smoothed_gain = 1.0;
                return false;
            }
            for s in near.iter_mut() {
                self.smoothed_gain += 0.08 * (1.0 - self.smoothed_gain);
                *s *= self.smoothed_gain;
            }
            return true;
        }

        let mut d_sq = 0.0f32;
        for &d in near.iter() {
            d_sq += d * d;
        }
        let d_rms = (d_sq / (FRAME_SAMPLES as f32)).sqrt();

        // Update coarse delay tracking (4x decimated cross-correlation across 0..300 ms).
        let best_corr = self.update_delay_estimate(near, d_rms);

        // Pass A: compute prior echo prediction using existing weights BEFORE modifying them.
        let mut y_prior = [0.0f32; FRAME_SAMPLES];
        let mut e_prior = [0.0f32; FRAME_SAMPLES];
        let mut y_prior_sq = 0.0f32;
        let mut e_prior_sq = 0.0f32;
        let mut dot_dy = 0.0f32;
        let mut far_win_sq = 0.0f32;

        let offset = self.tap_offset;
        for n in 0..FRAME_SAMPLES {
            let newest = AEC_HISTORY_BASE + n - offset;
            let start = newest + 1 - AEC_FILTER_LEN;
            let far_slice = &self.far_history[start..=newest];
            far_win_sq += far_slice[AEC_FILTER_LEN - 1] * far_slice[AEC_FILTER_LEN - 1];
            let mut acc = 0.0f32;
            // weights[0] pairs with newest (far_slice[L - 1]), weights[k] with far_slice[L - 1 - k].
            for (w, &x) in self.weights.iter().zip(far_slice.iter().rev()) {
                acc += w * x;
            }
            let d = near[n];
            let e = d - acc;
            y_prior[n] = acc;
            e_prior[n] = e;
            y_prior_sq += acc * acc;
            e_prior_sq += e * e;
            dot_dy += d * acc;
        }

        let y_prior_rms = (y_prior_sq / (FRAME_SAMPLES as f32)).sqrt();
        let e_prior_rms = (e_prior_sq / (FRAME_SAMPLES as f32)).sqrt();
        let far_win_rms = (far_win_sq / (FRAME_SAMPLES as f32)).sqrt();

        let weight_norm_sq: f32 = self.weights.iter().map(|w| w * w).sum();
        let filter_mature = weight_norm_sq > 2.0e-3 && y_prior_rms > 1.5e-3;

        // Check correlation of residual error `e_prior` with aligned far-end to distinguish
        // unconverged echo from genuine uncorrelated near-end double-talk.
        let err_far_corr = self.window_max_correlation(&e_prior, e_prior_rms);

        let is_double_talk = if filter_mature {
            // Residual error significantly exceeds predicted echo and is uncorrelated with far-end.
            e_prior_rms > 0.95 * y_prior_rms && e_prior_rms > 0.72 * d_rms && err_far_corr < 0.42
        } else {
            // Before filter convergence, avoid adapting if microphone energy is active but uncorrelated with far-end.
            d_rms > 2.0e-3 && best_corr < 0.25 && err_far_corr < 0.28
        };

        let mut out_err = e_prior;
        let mut final_e_rms = e_prior_rms;
        let mut final_y_rms = y_prior_rms;

        if !is_double_talk && far_win_rms > SILENCE_RMS && d_rms > 1.0e-5 {
            self.weight_backup.copy_from_slice(&self.weights);
            let mut e_adapt = [0.0f32; FRAME_SAMPLES];
            let mut e_adapt_sq = 0.0f32;
            let mut y_adapt_sq = 0.0f32;

            for n in 0..FRAME_SAMPLES {
                let newest = AEC_HISTORY_BASE + n - offset;
                let start = newest + 1 - AEC_FILTER_LEN;
                let far_slice = &self.far_history[start..=newest];

                let mut y = 0.0f32;
                let mut power = NLMS_EPS;
                for (w, &x) in self.weights.iter().zip(far_slice.iter().rev()) {
                    y += w * x;
                    power += x * x;
                }
                let d = near[n];
                let e = d - y;
                e_adapt[n] = e;
                e_adapt_sq += e * e;
                y_adapt_sq += y * y;

                if power > NLMS_EPS * 1.5 {
                    let step = (NLMS_MU * e) / power;
                    for (w, &x) in self.weights.iter_mut().zip(far_slice.iter().rev()) {
                        *w = (*w * NLMS_LEAK + step * x).clamp(-2.0, 2.0);
                    }
                }
            }

            // Divergence / uncorrelated speech guard: roll back if adaptation increased frame energy.
            if e_adapt_sq <= d_sq * 1.02 && e_adapt_sq.is_finite() {
                out_err = e_adapt;
                final_e_rms = (e_adapt_sq / (FRAME_SAMPLES as f32)).sqrt();
                final_y_rms = (y_adapt_sq / (FRAME_SAMPLES as f32)).sqrt();
            } else {
                self.weights.copy_from_slice(&self.weight_backup);
                if e_prior_sq > d_sq {
                    out_err.copy_from_slice(near);
                    final_e_rms = d_rms;
                }
            }
        } else if !filter_mature && is_double_talk {
            // Uncorrelated near-end speech before filter maturity: pass unaltered.
            out_err.copy_from_slice(near);
            final_e_rms = d_rms;
        }

        // Compute soft residual gain: suppress leftover echo tail during far-end single-talk,
        // immediately restore gain -> 1.0 during double-talk so near-end voice is never clipped.
        let pred_corr = if d_rms > 1.0e-5 && y_prior_rms > 1.0e-5 {
            (dot_dy.abs() / ((FRAME_SAMPLES as f32) * d_rms * y_prior_rms + 1.0e-6)).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let echo_dominated = !is_double_talk
            && d_rms > 1.0e-5
            && (final_e_rms < 0.68 * d_rms || (pred_corr > 0.65 && final_e_rms < 0.85 * final_y_rms));

        let target_gain = if echo_dominated {
            let ratio = (final_e_rms / (d_rms + 1.0e-6)).clamp(0.0, 1.0);
            (0.18 + 0.95 * ratio).clamp(0.18, 0.85)
        } else {
            1.0
        };

        for n in 0..FRAME_SAMPLES {
            let alpha = if target_gain > self.smoothed_gain { 0.10 } else { 0.02 };
            self.smoothed_gain += alpha * (target_gain - self.smoothed_gain);
            near[n] = out_err[n] * self.smoothed_gain;
        }
        true
    }

    fn update_delay_estimate(&mut self, near: &[f32; FRAME_SAMPLES], d_rms: f32) -> f32 {
        const DECIM: usize = 4;
        const PTS: usize = FRAME_SAMPLES / DECIM;

        let mut near_e = 0.0f32;
        for m in 0..PTS {
            let v = near[m * DECIM];
            near_e += v * v;
        }

        if d_rms < 1.5e-4 || near_e < 1.0e-7 {
            // Microphone is silent: lags where far-end is loud cannot be the true echo delay.
            for idx in 0..AEC_NUM_LAGS {
                let lag = idx * AEC_LAG_STEP;
                let mut far_e = 0.0f32;
                for m in 0..PTS {
                    let x = self.far_history[AEC_HISTORY_BASE + m * DECIM - lag];
                    far_e += x * x;
                }
                if far_e > 5.0e-4 {
                    self.lag_scores[idx] *= 0.60;
                }
            }
            return 0.0;
        }

        let mut best_idx = 0usize;
        let mut best_score = 0.0f32;
        let mut max_inst_corr = 0.0f32;

        for idx in 0..AEC_NUM_LAGS {
            let lag = idx * AEC_LAG_STEP;
            let mut dot = 0.0f32;
            let mut far_e = 0.0f32;
            for m in 0..PTS {
                let x = self.far_history[AEC_HISTORY_BASE + m * DECIM - lag];
                dot += near[m * DECIM] * x;
                far_e += x * x;
            }
            if far_e > 1.0e-6 {
                let corr = (dot.abs() / (near_e * far_e).sqrt()).clamp(0.0, 1.0);
                if corr > max_inst_corr {
                    max_inst_corr = corr;
                }
                self.lag_scores[idx] = 0.84 * self.lag_scores[idx] + 0.16 * corr;
            } else {
                self.lag_scores[idx] *= 0.96;
            }
            let s = self.lag_scores[idx];
            if s > best_score {
                best_score = s;
                best_idx = idx;
            }
        }

        let best_lag = best_idx * AEC_LAG_STEP;
        let cur_start = self.tap_offset;
        let cur_end = cur_start + AEC_FILTER_LEN;
        let in_sweet_spot = if cur_start == 0 {
            best_lag + 48 <= cur_end
        } else {
            best_lag >= cur_start + 16 && best_lag + 48 <= cur_end
        };

        if !in_sweet_spot && best_score > 0.34 {
            let mut window_best = 0.0f32;
            let first_idx = cur_start / AEC_LAG_STEP;
            let last_idx = ((cur_end - 1) / AEC_LAG_STEP).min(AEC_NUM_LAGS - 1);
            for idx in first_idx..=last_idx {
                if self.lag_scores[idx] > window_best {
                    window_best = self.lag_scores[idx];
                }
            }
            if best_score > window_best + 0.08 {
                let new_offset = best_lag.saturating_sub(32).min(AEC_MAX_DELAY_SAMPLES);
                self.realign_weights(new_offset);
            }
        }

        max_inst_corr.max(best_score)
    }

    fn window_max_correlation(&self, sig: &[f32; FRAME_SAMPLES], sig_rms: f32) -> f32 {
        if sig_rms < 1.0e-5 {
            return 0.0;
        }
        const DECIM: usize = 4;
        const PTS: usize = FRAME_SAMPLES / DECIM;
        let mut sig_e = 0.0f32;
        for m in 0..PTS {
            let v = sig[m * DECIM];
            sig_e += v * v;
        }
        if sig_e < 1.0e-8 {
            return 0.0;
        }
        let mut max_corr = 0.0f32;
        let mut lag = self.tap_offset;
        let end_lag = (self.tap_offset + AEC_FILTER_LEN).min(AEC_MAX_DELAY_SAMPLES);
        while lag <= end_lag {
            let mut dot = 0.0f32;
            let mut far_e = 0.0f32;
            for m in 0..PTS {
                let x = self.far_history[AEC_HISTORY_BASE + m * DECIM - lag];
                dot += sig[m * DECIM] * x;
                far_e += x * x;
            }
            if far_e > 1.0e-6 {
                let c = (dot.abs() / (sig_e * far_e).sqrt()).clamp(0.0, 1.0);
                if c > max_corr {
                    max_corr = c;
                }
            }
            lag += 8;
        }
        max_corr
    }

    fn realign_weights(&mut self, new_offset: usize) {
        let old_offset = self.tap_offset;
        if new_offset == old_offset {
            return;
        }
        let mut shifted = vec![0.0f32; AEC_FILTER_LEN];
        for (k, &w) in self.weights.iter().enumerate() {
            let abs_delay = old_offset + k;
            if abs_delay >= new_offset && abs_delay < new_offset + AEC_FILTER_LEN {
                shifted[abs_delay - new_offset] = w;
            }
        }
        self.weights = shifted;
        self.tap_offset = new_offset;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine_bytes_i16(sample_rate: u32, channels: u16, freq_hz: f32, amp: f32, duration_ms: usize) -> Vec<u8> {
        let total_frames = (sample_rate as usize * duration_ms) / 1000;
        let mut out = Vec::with_capacity(total_frames * usize::from(channels) * 2);
        for n in 0..total_frames {
            let t = n as f32 / sample_rate as f32;
            let s = ((2.0 * PI * freq_hz * t).sin() * amp * 32767.0)
                .round()
                .clamp(-32768.0, 32767.0) as i16;
            for _ in 0..channels {
                out.extend_from_slice(&s.to_le_bytes());
            }
        }
        out
    }

    #[test]
    fn downmixes_and_resamples_48k_stereo_to_16k_mono_640b_frames() {
        let mut dsp = DspPipeline::new(InputFormat::PCM_48K_STEREO);
        let raw = sine_bytes_i16(48_000, 2, 1000.0, 0.5, 200);
        let mut frames = Vec::new();
        let mut levels = Vec::new();

        // Feed in irregular chunk sizes to verify leftover-byte handling.
        for chunk in raw.chunks(137) {
            dsp.process_bytes(chunk, |f| frames.push(f), |l| levels.push(l));
        }

        // 200 ms -> ~10 frames of 20 ms (9-10 due to 1-sample resampler warmup).
        assert!(frames.len() >= 9 && frames.len() <= 10, "got {} frames", frames.len());
        for frame in &frames {
            assert_eq!(frame.len(), FRAME_BYTES);
        }
        // 200 ms -> 3-4 level snapshots at 50 ms each.
        assert!(levels.len() >= 3 && levels.len() <= 4, "got {} levels", levels.len());
        let last = levels.last().unwrap();
        assert!(last.rms > 0.2, "expected audible RMS, got {}", last.rms);
        assert!(last.peak > 0.3, "expected audible peak, got {}", last.peak);
        // 1000 Hz should excite the 900 Hz band (index 3) more than 120 Hz (index 0).
        assert!(last.bands[3] > last.bands[0], "bands: {:?}", last.bands);
    }

    #[test]
    fn high_pass_filter_removes_dc_offset_while_passing_speech() {
        let mut dsp = DspPipeline::new(InputFormat::PCM_16K_MONO);
        // 250 ms of constant DC = 0.6.
        let dc_sample = (0.6 * 32767.0) as i16;
        let mut dc_raw = Vec::with_capacity(16_000 / 4 * 2);
        for _ in 0..(16_000 / 4) {
            dc_raw.extend_from_slice(&dc_sample.to_le_bytes());
        }
        let mut levels = Vec::new();
        dsp.process_bytes(&dc_raw, |_| {}, |l| levels.push(l));
        let settled = levels.last().expect("level snapshot");
        assert!(settled.rms < 0.02, "DC should be strongly attenuated, got {}", settled.rms);
    }

    #[test]
    fn soft_limiter_prevents_hard_clipping_and_handles_nan() {
        assert_eq!(soft_limit(f32::NAN), 0.0);
        assert_eq!(soft_limit(f32::INFINITY), 0.0);
        assert!((soft_limit(0.5) - 0.5).abs() < 1e-6);
        assert!(soft_limit(5.0) < 1.0 && soft_limit(5.0) > 0.9);
        assert!(soft_limit(-5.0) > -1.0 && soft_limit(-5.0) < -0.9);
    }

    #[test]
    fn ring_buffer_bounds_latency_and_counts_drops() {
        let mut rb = PcmRingBuffer::new(3);
        for i in 0u8..5 {
            let mut frame = [0u8; FRAME_BYTES];
            frame[0] = i;
            rb.push(frame);
        }
        assert_eq!(rb.len(), 3);
        assert_eq!(rb.dropped(), 2);
        assert_eq!(rb.pop().unwrap()[0], 2);
        assert_eq!(rb.pop().unwrap()[0], 3);
        assert_eq!(rb.pop().unwrap()[0], 4);
        assert!(rb.pop().is_none());
    }

    fn rms_of(samples: &[f32]) -> f32 {
        if samples.is_empty() {
            return 0.0;
        }
        let sum_sq: f64 = samples.iter().map(|&x| f64::from(x) * f64::from(x)).sum();
        (sum_sq / (samples.len() as f64)).sqrt() as f32
    }

    /// Synthesizes a broadband speech-like signal (voiced harmonics + envelope modulation + deterministic noise)
    /// so correlation and adaptive FIR behavior reflect realistic human speech rather than degenerate single tones.
    fn synthetic_voice(num_samples: usize, f0_hz: f32, seed: u32, amp: f32) -> Vec<f32> {
        let sr = TARGET_SAMPLE_RATE as f32;
        let mut lcg = seed.max(1);
        let mut out = Vec::with_capacity(num_samples);
        for n in 0..num_samples {
            let t = (n as f32) / sr;
            lcg = lcg.wrapping_mul(1664525).wrapping_add(1013904223);
            let noise = (((lcg >> 16) as f32) / 32768.0 - 1.0) * 0.15;
            let env = 0.55 + 0.45 * (2.0 * PI * 4.5 * t).sin();
            let harmonic = 0.50 * (2.0 * PI * f0_hz * t).sin()
                + 0.30 * (2.0 * PI * (2.13 * f0_hz) * t + 0.4).sin()
                + 0.18 * (2.0 * PI * (3.41 * f0_hz) * t + 1.1).sin()
                + 0.10 * (2.0 * PI * (5.27 * f0_hz) * t + 2.0).sin()
                + noise;
            out.push((harmonic * env * amp).clamp(-0.95, 0.95));
        }
        out
    }

    #[test]
    fn aec_suppresses_delayed_linear_echo_significantly() {
        let total_samples = FRAME_SAMPLES * 60; // 1.2 s
        let far = synthetic_voice(total_samples, 185.0, 0xA11C_E001, 0.75);
        // Simulate 64 ms (1024 samples) direct speaker->mic delay + 70 ms room reflection.
        let delay1 = 1024usize;
        let delay2 = 1120usize;
        let mut echo = vec![0.0f32; total_samples];
        for n in 0..total_samples {
            let d1 = if n >= delay1 { 0.58 * far[n - delay1] } else { 0.0 };
            let d2 = if n >= delay2 { -0.16 * far[n - delay2] } else { 0.0 };
            echo[n] = d1 + d2;
        }

        let mut aec = AcousticEchoCanceller::new();
        let mut cancelled = Vec::with_capacity(total_samples);
        for frame_idx in 0..60 {
            let range = (frame_idx * FRAME_SAMPLES)..((frame_idx + 1) * FRAME_SAMPLES);
            let mut near_frame = [0.0f32; FRAME_SAMPLES];
            let mut far_frame = [0.0f32; FRAME_SAMPLES];
            near_frame.copy_from_slice(&echo[range.clone()]);
            far_frame.copy_from_slice(&far[range]);
            aec.process_frame_f32(&mut near_frame, &far_frame);
            cancelled.extend_from_slice(&near_frame);
        }

        // Measure converged tail (last 0.6 s = frames 30..60).
        let tail = (30 * FRAME_SAMPLES)..total_samples;
        let before_rms = rms_of(&echo[tail.clone()]);
        let after_rms = rms_of(&cancelled[tail]);
        assert!(before_rms > 0.08, "expected audible echo input, got {before_rms}");
        assert!(
            after_rms < before_rms * 0.20,
            "expected >= 80% RMS echo reduction (>14 dB), before={before_rms:.4}, after={after_rms:.4}"
        );
    }

    #[test]
    fn aec_preserves_pure_near_end_signal_when_far_end_is_silent() {
        let total_samples = FRAME_SAMPLES * 25;
        let near_voice = synthetic_voice(total_samples, 240.0, 0xBEEF_1234, 0.40);
        let mut aec = AcousticEchoCanceller::new();
        let silent_far = [0.0f32; FRAME_SAMPLES];

        for frame_idx in 0..25 {
            let range = (frame_idx * FRAME_SAMPLES)..((frame_idx + 1) * FRAME_SAMPLES);
            let mut mic_frame = [0.0f32; FRAME_SAMPLES];
            mic_frame.copy_from_slice(&near_voice[range.clone()]);
            let modified = aec.process_frame_f32(&mut mic_frame, &silent_far);
            assert!(!modified, "silent far-end must leave near-end untouched");
            assert_eq!(&mic_frame[..], &near_voice[range]);
        }
    }

    #[test]
    fn aec_preserves_double_talk_near_end_speech_without_clipping_candidate() {
        let converge_frames = 35; // 700 ms echo-only convergence
        let dt_frames = 25; // 500 ms simultaneous double-talk
        let total_frames = converge_frames + dt_frames;
        let total_samples = FRAME_SAMPLES * total_frames;

        let far = synthetic_voice(total_samples, 165.0, 0x1111_2222, 0.42);
        let candidate = synthetic_voice(total_samples, 265.0, 0x7777_8888, 0.45);
        let delay = 800usize; // 50 ms acoustic delay

        let mut aec = AcousticEchoCanceller::new();
        let mut dt_output = Vec::with_capacity(dt_frames * FRAME_SAMPLES);
        let mut dt_clean_ref = Vec::with_capacity(dt_frames * FRAME_SAMPLES);

        for frame_idx in 0..total_frames {
            let range = (frame_idx * FRAME_SAMPLES)..((frame_idx + 1) * FRAME_SAMPLES);
            let mut near_frame = [0.0f32; FRAME_SAMPLES];
            let mut far_frame = [0.0f32; FRAME_SAMPLES];
            far_frame.copy_from_slice(&far[range.clone()]);

            for i in 0..FRAME_SAMPLES {
                let idx = frame_idx * FRAME_SAMPLES + i;
                let echo_sample = if idx >= delay { 0.50 * far[idx - delay] } else { 0.0 };
                let near_sample = if frame_idx >= converge_frames { candidate[idx] } else { 0.0 };
                near_frame[i] = near_sample + echo_sample;
            }

            if frame_idx >= converge_frames {
                dt_clean_ref.extend_from_slice(&candidate[range]);
            }
            aec.process_frame_f32(&mut near_frame, &far_frame);
            if frame_idx >= converge_frames {
                dt_output.extend_from_slice(&near_frame);
            }
        }

        let clean_rms = rms_of(&dt_clean_ref);
        let out_rms = rms_of(&dt_output);
        assert!(
            out_rms > clean_rms * 0.70,
            "double-talk candidate voice must not be attenuated away: clean_rms={clean_rms:.4}, out_rms={out_rms:.4}"
        );

        // Verify waveform fidelity to candidate speech (strong positive correlation with candidate, echo removed).
        let dot: f64 = dt_output
            .iter()
            .zip(dt_clean_ref.iter())
            .map(|(&a, &b)| f64::from(a) * f64::from(b))
            .sum();
        let norm_a: f64 = dt_output.iter().map(|&a| f64::from(a) * f64::from(a)).sum();
        let norm_b: f64 = dt_clean_ref.iter().map(|&b| f64::from(b) * f64::from(b)).sum();
        let corr = (dot / (norm_a * norm_b).sqrt()) as f32;
        assert!(
            corr > 0.80,
            "expected preserved candidate waveform correlation > 0.80 during double-talk, got {corr:.4}"
        );
    }
}
