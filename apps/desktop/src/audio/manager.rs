#![allow(dead_code)]

//! Track lifecycle manager: `LocalPreview` <-> `Streaming` seamless transitions,
//! hot-plug device tracking, automatic fallback to `"default"`, and bounded ring buffering.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::audio::dsp::{
    AcousticEchoCanceller, DspPipeline, InputFormat, LevelSnapshot, PcmRingBuffer, FRAME_BYTES,
    NUM_SPECTRUM_BANDS,
};
use crate::audio::{
    AudioBackendKind, AudioDevice, AudioDeviceList, AudioLevel, AudioStatus, AudioTrack,
    TrackMode, TrackState, DEFAULT_DEVICE_ID, DEFAULT_DEVICE_LABEL,
};

/// Result of a single non-blocking/timed read from a platform capture stream.
pub enum CaptureRead {
    /// Captured `usize` raw audio bytes into the provided buffer.
    Data(usize),
    /// Captured `usize` bytes of silence (buffer already zeroed).
    Silence(usize),
    /// Stream was transparently moved to another device (e.g. Bluetooth HFP/A2DP or default switch).
    DeviceMoved(Option<String>),
    /// Sink/source is temporarily suspended (e.g. no audio playing on system output). Not an error!
    Suspended,
    /// Capture stream ended cleanly or due to stop signal.
    Eof,
    /// Recoverable capture error (triggers fallback / reconnect).
    Error(String),
}

pub trait CaptureStream: Send {
    fn format(&self) -> InputFormat;
    fn resolved_device_id(&self) -> &str;
    fn read_chunk(&mut self, buf: &mut [u8], stop: &AtomicBool) -> CaptureRead;
    fn stop(&mut self);
}

pub struct HotplugHandle {
    stop: Arc<AtomicBool>,
    cleanup: Option<Box<dyn FnOnce() + Send>>,
    thread: Option<JoinHandle<()>>,
}

impl HotplugHandle {
    pub fn from_thread(stop: Arc<AtomicBool>, thread: JoinHandle<()>) -> Self {
        Self {
            stop,
            cleanup: None,
            thread: Some(thread),
        }
    }

    pub fn with_cleanup(
        stop: Arc<AtomicBool>,
        thread: JoinHandle<()>,
        cleanup: Box<dyn FnOnce() + Send>,
    ) -> Self {
        Self {
            stop,
            cleanup: Some(cleanup),
            thread: Some(thread),
        }
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(cleanup) = self.cleanup.take() {
            cleanup();
        }
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for HotplugHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

pub trait AudioBackend: Send + Sync {
    fn kind(&self) -> AudioBackendKind;
    fn list_devices(&self) -> Result<AudioDeviceList, String>;
    fn open_capture(&self, track: AudioTrack, device_id: &str) -> Result<Box<dyn CaptureStream>, String>;
    fn start_hotplug_watcher(&self, on_change: Box<dyn Fn() + Send + Sync>) -> Option<HotplugHandle>;
}

/// Sink for 640-byte 20 ms PCM S16LE @ 16 kHz frames (wired to the sidecar binary pipe).
pub trait PcmFrameSink: Send + Sync {
    fn send_frame(&self, track: AudioTrack, pcm: &[u8; FRAME_BYTES]) -> bool;
}

/// Event observer for Tauri window emissions or tests.
pub trait AudioEventObserver: Send + Sync {
    fn on_devices_changed(&self, devices: &AudioDeviceList);
    fn on_state_changed(&self, state: &TrackState);
    fn on_level(&self, level: &AudioLevel);
}

struct TrackWorker {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl TrackWorker {
    fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for TrackWorker {
    fn drop(&mut self) {
        self.stop();
    }
}

struct TrackSlot {
    selected_device_id: String,
    resolved_device_id: Option<String>,
    enabled: bool,
    suspended: bool,
    fallback_active: bool,
    last_error: Option<String>,
    frames_captured: u64,
    frames_dropped: u64,
    worker: Option<TrackWorker>,
}

impl TrackSlot {
    fn new() -> Self {
        Self {
            selected_device_id: DEFAULT_DEVICE_ID.to_owned(),
            resolved_device_id: None,
            enabled: false,
            suspended: false,
            fallback_active: false,
            last_error: None,
            frames_captured: 0,
            frames_dropped: 0,
            worker: None,
        }
    }

    fn snapshot(&self, track: AudioTrack, streaming_allowed: bool) -> TrackState {
        let mode = if !self.enabled {
            TrackMode::Off
        } else if streaming_allowed {
            TrackMode::Streaming
        } else {
            TrackMode::LocalPreview
        };
        TrackState {
            track,
            mode,
            selected_device_id: self.selected_device_id.clone(),
            resolved_device_id: self.resolved_device_id.clone(),
            suspended: self.suspended,
            fallback_active: self.fallback_active,
            last_error: self.last_error.clone(),
            frames_captured: self.frames_captured,
            frames_dropped: self.frames_dropped,
        }
    }
}

struct ManagerInner {
    closed: bool,
    microphone: TrackSlot,
    system: TrackSlot,
    cached_devices: AudioDeviceList,
    hotplug: Option<HotplugHandle>,
}

/// Capacity of the shared `System` -> `Microphone` far-end reference ring buffer (25 * 20 ms = 500 ms).
const FAR_END_BUFFER_FRAMES: usize = 25;
/// Maximum age of the latest `System` frame before the reference is considered stale and bypassed.
const FAR_END_FRESHNESS_MS: u64 = 350;
/// Maximum sequence lag before the microphone reader resynchronizes to the live `System` head.
const FAR_END_MAX_LAG_FRAMES: u64 = 4;

#[derive(Clone, Copy)]
struct FarEndFrame {
    seq: u64,
    pcm: [u8; FRAME_BYTES],
}

/// Thread-safe bounded queue of recent 20 ms 16 kHz mono frames from `AudioTrack::System`
/// used as the far-end reference for `AcousticEchoCanceller` on `AudioTrack::Microphone`.
struct FarEndReferenceBuffer {
    active: bool,
    latest_seq: u64,
    last_pushed_at: Option<Instant>,
    frames: VecDeque<FarEndFrame>,
}

impl FarEndReferenceBuffer {
    fn new() -> Self {
        Self {
            active: false,
            latest_seq: 0,
            last_pushed_at: None,
            frames: VecDeque::with_capacity(FAR_END_BUFFER_FRAMES),
        }
    }

    fn push_frame(&mut self, pcm: [u8; FRAME_BYTES], now: Instant) {
        self.active = true;
        self.last_pushed_at = Some(now);
        self.latest_seq = self.latest_seq.wrapping_add(1);
        if self.frames.len() >= FAR_END_BUFFER_FRAMES {
            self.frames.pop_front();
        }
        self.frames.push_back(FarEndFrame {
            seq: self.latest_seq,
            pcm,
        });
    }

    fn deactivate(&mut self) {
        self.active = false;
        self.last_pushed_at = None;
        self.frames.clear();
    }

    fn is_fresh(&self, now: Instant) -> bool {
        self.active
            && !self.frames.is_empty()
            && self
                .last_pushed_at
                .is_some_and(|at| now.saturating_duration_since(at) <= Duration::from_millis(FAR_END_FRESHNESS_MS))
    }

    fn frame_by_seq(&self, seq: u64) -> Option<[u8; FRAME_BYTES]> {
        let front_seq = self.frames.front()?.seq;
        if seq < front_seq {
            return None;
        }
        let idx = usize::try_from(seq - front_seq).ok()?;
        self.frames.get(idx).map(|f| f.pcm)
    }
}

enum FarEndFetch {
    Inactive,
    Underrun,
    Frames {
        catchup: Option<[u8; FRAME_BYTES]>,
        current: [u8; FRAME_BYTES],
    },
}

#[derive(Default)]
struct MicFarEndReader {
    initialized: bool,
    expected_seq: u64,
    underrun_credit: usize,
}

impl MicFarEndReader {
    fn reset(&mut self) {
        self.initialized = false;
        self.expected_seq = 0;
        self.underrun_credit = 0;
    }

    fn next_for_mic(&mut self, buf: &FarEndReferenceBuffer, now: Instant) -> FarEndFetch {
        if !buf.is_fresh(now) {
            return FarEndFetch::Inactive;
        }
        let Some(oldest_seq) = buf.frames.front().map(|f| f.seq) else {
            return FarEndFetch::Inactive;
        };
        let latest_seq = buf.latest_seq;

        if !self.initialized
            || self.expected_seq < oldest_seq
            || latest_seq.saturating_sub(self.expected_seq) > FAR_END_MAX_LAG_FRAMES
        {
            self.expected_seq = if latest_seq > oldest_seq {
                latest_seq - 1
            } else {
                latest_seq
            };
            self.initialized = true;
            self.underrun_credit = 0;
        }

        let mut catchup = None;
        if self.underrun_credit > 0 && self.expected_seq < latest_seq {
            catchup = buf.frame_by_seq(self.expected_seq);
            self.expected_seq += 1;
            self.underrun_credit -= 1;
        }

        if self.expected_seq <= latest_seq {
            if let Some(current) = buf.frame_by_seq(self.expected_seq) {
                self.expected_seq += 1;
                return FarEndFetch::Frames { catchup, current };
            }
        }

        self.underrun_credit = (self.underrun_credit + 1).min(2);
        FarEndFetch::Underrun
    }
}

impl ManagerInner {
    fn slot(&self, track: AudioTrack) -> &TrackSlot {
        match track {
            AudioTrack::Microphone => &self.microphone,
            AudioTrack::System => &self.system,
        }
    }

    fn slot_mut(&mut self, track: AudioTrack) -> &mut TrackSlot {
        match track {
            AudioTrack::Microphone => &mut self.microphone,
            AudioTrack::System => &mut self.system,
        }
    }
}

/// Core audio manager coordinating both tracks, DSP, hot-plug, and streaming gate.
pub struct AudioManager {
    backend: Arc<dyn AudioBackend>,
    pcm_sink: Arc<dyn PcmFrameSink>,
    observer: Arc<Mutex<Option<Arc<dyn AudioEventObserver>>>>,
    streaming_allowed: Arc<AtomicBool>,
    far_end_ref: Arc<Mutex<FarEndReferenceBuffer>>,
    inner: Arc<Mutex<ManagerInner>>,
}

impl AudioManager {
    pub fn new(backend: Arc<dyn AudioBackend>, pcm_sink: Arc<dyn PcmFrameSink>) -> Arc<Self> {
        let backend_kind = backend.kind();
        let manager = Arc::new(Self {
            backend,
            pcm_sink,
            observer: Arc::new(Mutex::new(None)),
            streaming_allowed: Arc::new(AtomicBool::new(false)),
            far_end_ref: Arc::new(Mutex::new(FarEndReferenceBuffer::new())),
            inner: Arc::new(Mutex::new(ManagerInner {
                closed: false,
                microphone: TrackSlot::new(),
                system: TrackSlot::new(),
                cached_devices: AudioDeviceList {
                    microphone: vec![virtual_default_device()],
                    system: vec![virtual_default_device()],
                    backend: backend_kind,
                },
                hotplug: None,
            })),
        });
        manager.start_hotplug();
        manager
    }

    pub fn set_observer(&self, observer: Arc<dyn AudioEventObserver>) {
        *self.observer.lock().expect("audio observer lock") = Some(observer);
    }

    fn emit_devices(&self, devices: &AudioDeviceList) {
        let obs = self.observer.lock().expect("audio observer lock").clone();
        if let Some(obs) = obs {
            obs.on_devices_changed(devices);
        }
    }

    fn emit_state(&self, state: &TrackState) {
        let obs = self.observer.lock().expect("audio observer lock").clone();
        if let Some(obs) = obs {
            obs.on_state_changed(state);
        }
    }

    fn emit_level(&self, level: &AudioLevel) {
        let obs = self.observer.lock().expect("audio observer lock").clone();
        if let Some(obs) = obs {
            obs.on_level(level);
        }
    }

    fn start_hotplug(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let handle = self.backend.start_hotplug_watcher(Box::new(move || {
            if let Some(mgr) = weak.upgrade() {
                mgr.handle_hotplug_event();
            }
        }));
        self.inner.lock().expect("audio manager lock").hotplug = handle;
    }

    pub fn handle_hotplug_event(self: &Arc<Self>) {
        let Ok(devices) = self.list_devices() else {
            return;
        };
        self.emit_devices(&devices);

        // Check if any enabled track's specifically-selected device disappeared.
        for track in [AudioTrack::Microphone, AudioTrack::System] {
            let needs_fallback = {
                let inner = self.inner.lock().expect("audio manager lock");
                if inner.closed {
                    return;
                }
                let slot = inner.slot(track);
                let list = match track {
                    AudioTrack::Microphone => &devices.microphone,
                    AudioTrack::System => &devices.system,
                };
                slot.enabled
                    && slot.selected_device_id != DEFAULT_DEVICE_ID
                    && !list.iter().any(|d| d.id == slot.selected_device_id)
            };
            if needs_fallback {
                let _ = self.fallback_to_default(track);
            }
        }
    }

    fn fallback_to_default(self: &Arc<Self>, track: AudioTrack) -> Result<TrackState, String> {
        let old_worker = {
            let mut inner = self.inner.lock().expect("audio manager lock");
            let slot = inner.slot_mut(track);
            slot.selected_device_id = DEFAULT_DEVICE_ID.to_owned();
            slot.fallback_active = true;
            slot.last_error = None;
            slot.worker.take()
        };
        if let Some(mut worker) = old_worker {
            worker.stop();
        }
        self.spawn_track_worker(track)
    }

    pub fn list_devices(&self) -> Result<AudioDeviceList, String> {
        let mut raw = self.backend.list_devices()?;
        raw.microphone = prepend_virtual_default(raw.microphone);
        raw.system = prepend_virtual_default(raw.system);
        self.inner.lock().expect("audio manager lock").cached_devices = raw.clone();
        Ok(raw)
    }

    pub fn status(&self) -> AudioStatus {
        let streaming_allowed = self.streaming_allowed.load(Ordering::Acquire);
        let inner = self.inner.lock().expect("audio manager lock");
        AudioStatus {
            backend: inner.cached_devices.backend,
            streaming_allowed,
            microphone: inner.microphone.snapshot(AudioTrack::Microphone, streaming_allowed),
            system: inner.system.snapshot(AudioTrack::System, streaming_allowed),
        }
    }

    /// Selects a device for `track`. If the track is already active, smoothly
    /// switches capture on the fly without changing `TrackMode`.
    pub fn select_device(
        self: &Arc<Self>,
        track: AudioTrack,
        device_id: String,
    ) -> Result<TrackState, String> {
        let normalized = if device_id.trim().is_empty() {
            DEFAULT_DEVICE_ID.to_owned()
        } else {
            device_id.trim().to_owned()
        };

        let (was_enabled, old_worker, state) = {
            let mut inner = self.inner.lock().expect("audio manager lock");
            if inner.closed {
                return Err("Аудиоподсистема завершает работу.".into());
            }
            let streaming = self.streaming_allowed.load(Ordering::Acquire);
            let slot = inner.slot_mut(track);
            if slot.selected_device_id == normalized {
                return Ok(slot.snapshot(track, streaming));
            }
            slot.selected_device_id = normalized;
            slot.fallback_active = false;
            slot.last_error = None;
            let was_enabled = slot.enabled;
            let old_worker = if was_enabled { slot.worker.take() } else { None };
            (was_enabled, old_worker, slot.snapshot(track, streaming))
        };

        if let Some(mut worker) = old_worker {
            worker.stop();
        }
        if was_enabled {
            self.spawn_track_worker(track)
        } else {
            self.emit_state(&state);
            Ok(state)
        }
    }

    /// Enables or disables a track. When enabled before a meeting starts, runs
    /// in `LocalPreview` (0 bytes sent to sidecar/network, live level in UI).
    /// When enabled during an authorized meeting, runs in `Streaming`.
    pub fn set_enabled(
        self: &Arc<Self>,
        track: AudioTrack,
        enabled: bool,
    ) -> Result<TrackState, String> {
        if !enabled {
            let (old_worker, state) = {
                let mut inner = self.inner.lock().expect("audio manager lock");
                let streaming = self.streaming_allowed.load(Ordering::Acquire);
                let slot = inner.slot_mut(track);
                slot.enabled = false;
                slot.suspended = false;
                slot.fallback_active = false;
                slot.last_error = None;
                let old_worker = slot.worker.take();
                (old_worker, slot.snapshot(track, streaming))
            };
            if let Some(mut worker) = old_worker {
                worker.stop();
            }
            if track == AudioTrack::System {
                self.far_end_ref.lock().expect("far-end ref lock").deactivate();
            }
            self.emit_state(&state);
            return Ok(state);
        }

        let old_worker = {
            let mut inner = self.inner.lock().expect("audio manager lock");
            if inner.closed {
                return Err("Аудиоподсистема завершает работу.".into());
            }
            let slot = inner.slot_mut(track);
            if slot.enabled && slot.worker.is_some() {
                let streaming = self.streaming_allowed.load(Ordering::Acquire);
                return Ok(slot.snapshot(track, streaming));
            }
            slot.enabled = true;
            slot.suspended = false;
            slot.last_error = None;
            slot.worker.take()
        };
        if let Some(mut worker) = old_worker {
            worker.stop();
        }
        self.spawn_track_worker(track)
    }

    /// Seamlessly toggles `LocalPreview` <-> `Streaming` for all active tracks
    /// without restarting hardware capture.
    pub fn set_streaming_allowed(&self, allowed: bool) {
        let prev = self.streaming_allowed.swap(allowed, Ordering::AcqRel);
        if prev == allowed {
            return;
        }
        let states = {
            let inner = self.inner.lock().expect("audio manager lock");
            [
                inner.microphone.snapshot(AudioTrack::Microphone, allowed),
                inner.system.snapshot(AudioTrack::System, allowed),
            ]
        };
        for state in &states {
            if state.mode != TrackMode::Off {
                self.emit_state(state);
            }
        }
    }

    /// Performs a 1-second local-only level check (never transmits audio).
    pub fn check_level(&self, track: AudioTrack, device_id: &str) -> Result<AudioLevel, String> {
        let requested = if device_id.trim().is_empty() {
            DEFAULT_DEVICE_ID
        } else {
            device_id.trim()
        };
        let mut stream = self.backend.open_capture(track, requested)?;
        let mut dsp = DspPipeline::new(stream.format());
        let stop = AtomicBool::new(false);
        let mut buf = vec![0u8; 4096];
        let deadline = Instant::now() + Duration::from_millis(900);

        let mut max_rms = 0.0f32;
        let mut max_peak = 0.0f32;
        let mut max_bands = [0.0f32; NUM_SPECTRUM_BANDS];
        let mut saw_suspended = false;

        while Instant::now() < deadline {
            match stream.read_chunk(&mut buf, &stop) {
                CaptureRead::Data(n) | CaptureRead::Silence(n) => {
                    dsp.process_bytes(&buf[..n], |_| {}, |snap| {
                        max_rms = max_rms.max(snap.rms);
                        max_peak = max_peak.max(snap.peak);
                        for i in 0..NUM_SPECTRUM_BANDS {
                            max_bands[i] = max_bands[i].max(snap.bands[i]);
                        }
                    });
                }
                CaptureRead::Suspended => {
                    saw_suspended = true;
                }
                CaptureRead::DeviceMoved(_) => {}
                CaptureRead::Eof => break,
                CaptureRead::Error(err) => {
                    stream.stop();
                    return Err(err);
                }
            }
        }
        stream.stop();

        Ok(AudioLevel {
            track,
            rms: max_rms,
            peak: max_peak,
            bands: max_bands,
            mode: TrackMode::LocalPreview,
            suspended: saw_suspended && max_peak == 0.0,
        })
    }

    pub fn stop_all(&self) {
        self.streaming_allowed.store(false, Ordering::Release);
        let (mic_worker, sys_worker, states) = {
            let mut inner = self.inner.lock().expect("audio manager lock");
            inner.microphone.enabled = false;
            inner.microphone.suspended = false;
            inner.system.enabled = false;
            inner.system.suspended = false;
            let mw = inner.microphone.worker.take();
            let sw = inner.system.worker.take();
            let states = [
                inner.microphone.snapshot(AudioTrack::Microphone, false),
                inner.system.snapshot(AudioTrack::System, false),
            ];
            (mw, sw, states)
        };
        if let Some(mut w) = mic_worker {
            w.stop();
        }
        if let Some(mut w) = sys_worker {
            w.stop();
        }
        self.far_end_ref.lock().expect("far-end ref lock").deactivate();
        for state in &states {
            self.emit_state(state);
        }
    }

    pub fn close(&self) {
        self.streaming_allowed.store(false, Ordering::Release);
        let (hotplug, mic_worker, sys_worker) = {
            let mut inner = self.inner.lock().expect("audio manager lock");
            inner.closed = true;
            inner.microphone.enabled = false;
            inner.system.enabled = false;
            (
                inner.hotplug.take(),
                inner.microphone.worker.take(),
                inner.system.worker.take(),
            )
        };
        if let Some(mut hp) = hotplug {
            hp.stop();
        }
        if let Some(mut w) = mic_worker {
            w.stop();
        }
        if let Some(mut w) = sys_worker {
            w.stop();
        }
        self.far_end_ref.lock().expect("far-end ref lock").deactivate();
    }

    fn spawn_track_worker(self: &Arc<Self>, track: AudioTrack) -> Result<TrackState, String> {
        let selected_device = {
            let inner = self.inner.lock().expect("audio manager lock");
            inner.slot(track).selected_device_id.clone()
        };

        // Try opening the requested device; if a specific device fails, auto-fallback to "default".
        let (stream, used_fallback) = match self.backend.open_capture(track, &selected_device) {
            Ok(s) => (s, false),
            Err(err) if selected_device != DEFAULT_DEVICE_ID => {
                match self.backend.open_capture(track, DEFAULT_DEVICE_ID) {
                    Ok(s) => (s, true),
                    Err(_) => {
                        let state = {
                            let mut inner = self.inner.lock().expect("audio manager lock");
                            let streaming = self.streaming_allowed.load(Ordering::Acquire);
                            let slot = inner.slot_mut(track);
                            slot.enabled = false;
                            slot.last_error = Some(err.clone());
                            slot.snapshot(track, streaming)
                        };
                        self.emit_state(&state);
                        return Err(err);
                    }
                }
            }
            Err(err) => {
                let state = {
                    let mut inner = self.inner.lock().expect("audio manager lock");
                    let streaming = self.streaming_allowed.load(Ordering::Acquire);
                    let slot = inner.slot_mut(track);
                    slot.enabled = false;
                    slot.last_error = Some(err.clone());
                    slot.snapshot(track, streaming)
                };
                self.emit_state(&state);
                return Err(err);
            }
        };

        // Re-check before spawning the worker thread so a concurrent stop/close never leaks a stream.
        {
            let inner = self.inner.lock().expect("audio manager lock");
            if inner.closed || !inner.slot(track).enabled {
                let streaming = self.streaming_allowed.load(Ordering::Acquire);
                let state = inner.slot(track).snapshot(track, streaming);
                drop(inner);
                drop(stream);
                return Ok(state);
            }
        }

        let resolved_id = stream.resolved_device_id().to_owned();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = stop.clone();
        let mgr = Arc::clone(self);

        let handle = thread::Builder::new()
            .name(format!("replika-audio-{}", track.as_str()))
            .spawn(move || {
                mgr.run_capture_loop(track, stream, stop_flag);
            })
            .map_err(|_| "Не удалось запустить поток захвата аудио.".to_owned())?;

        let worker = TrackWorker {
            stop,
            thread: Some(handle),
        };

        let (state, aborted_worker) = {
            let mut inner = self.inner.lock().expect("audio manager lock");
            let streaming = self.streaming_allowed.load(Ordering::Acquire);
            if inner.closed || !inner.slot(track).enabled {
                (inner.slot(track).snapshot(track, streaming), Some(worker))
            } else {
                let slot = inner.slot_mut(track);
                if used_fallback {
                    slot.selected_device_id = DEFAULT_DEVICE_ID.to_owned();
                    slot.fallback_active = true;
                }
                slot.resolved_device_id = Some(resolved_id);
                slot.suspended = false;
                slot.last_error = None;
                let replaced = slot.worker.replace(worker);
                (slot.snapshot(track, streaming), replaced)
            }
        };
        if let Some(mut stale) = aborted_worker {
            stale.stop();
        }
        self.emit_state(&state);
        Ok(state)
    }

    fn run_capture_loop(
        self: Arc<Self>,
        track: AudioTrack,
        mut stream: Box<dyn CaptureStream>,
        stop: Arc<AtomicBool>,
    ) {
        let mut dsp = DspPipeline::new(stream.format());
        let mut aec = if track == AudioTrack::Microphone {
            Some(AcousticEchoCanceller::new())
        } else {
            None
        };
        let mut far_reader = MicFarEndReader::default();
        let mut ring = PcmRingBuffer::with_default_capacity();
        let mut read_buf = vec![0u8; 4096];
        let mut last_suspended_emit = Instant::now() - Duration::from_secs(1);
        let mut reconnect_delay_ms = 250u64;

        while !stop.load(Ordering::Acquire) {
            match stream.read_chunk(&mut read_buf, &stop) {
                CaptureRead::Data(n) | CaptureRead::Silence(n) => {
                    reconnect_delay_ms = 250;
                    self.mark_suspended(track, false);
                    let streaming = self.streaming_allowed.load(Ordering::Acquire);
                    let mut new_frames = 0u64;

                    dsp.process_bytes(
                        &read_buf[..n],
                        |mut frame| {
                            new_frames += 1;
                            match track {
                                AudioTrack::System => {
                                    self.far_end_ref
                                        .lock()
                                        .expect("far-end ref lock")
                                        .push_frame(frame, Instant::now());
                                }
                                AudioTrack::Microphone => {
                                    if let Some(canceller) = aec.as_mut() {
                                        let fetch = {
                                            let guard = self.far_end_ref.lock().expect("far-end ref lock");
                                            far_reader.next_for_mic(&guard, Instant::now())
                                        };
                                        match fetch {
                                            FarEndFetch::Inactive => {
                                                if far_reader.initialized {
                                                    far_reader.reset();
                                                    canceller.reset();
                                                }
                                            }
                                            FarEndFetch::Underrun => {}
                                            FarEndFetch::Frames { catchup, current } => {
                                                if let Some(extra) = catchup {
                                                    canceller.push_far_end_pcm(&extra);
                                                }
                                                canceller.process_frame_pcm(&mut frame, &current);
                                            }
                                        }
                                    }
                                }
                            }
                            if streaming {
                                ring.push(frame);
                            }
                        },
                        |snap: LevelSnapshot| {
                            let mode = if self.streaming_allowed.load(Ordering::Acquire) {
                                TrackMode::Streaming
                            } else {
                                TrackMode::LocalPreview
                            };
                            self.emit_level(&AudioLevel {
                                track,
                                rms: snap.rms,
                                peak: snap.peak,
                                bands: snap.bands,
                                mode,
                                suspended: false,
                            });
                        },
                    );

                    // Drain buffered 640-byte frames ONLY when streaming is authorized.
                    if self.streaming_allowed.load(Ordering::Acquire) {
                        while let Some(frame) = ring.pop() {
                            if !self.pcm_sink.send_frame(track, &frame) {
                                // Sidecar pipe temporarily disconnected; keep remaining frames bounded in ring.
                                break;
                            }
                        }
                    } else if !ring.is_empty() {
                        // Never retain unsent audio when streaming is disabled.
                        ring.clear();
                    }

                    if new_frames > 0 {
                        let mut inner = self.inner.lock().expect("audio manager lock");
                        let slot = inner.slot_mut(track);
                        slot.frames_captured = slot.frames_captured.saturating_add(new_frames);
                        slot.frames_dropped = ring.dropped();
                    }
                }
                CaptureRead::DeviceMoved(new_dev) => {
                    let state = {
                        let mut inner = self.inner.lock().expect("audio manager lock");
                        let streaming = self.streaming_allowed.load(Ordering::Acquire);
                        let slot = inner.slot_mut(track);
                        if let Some(dev) = new_dev {
                            slot.resolved_device_id = Some(dev);
                        }
                        slot.last_error = None;
                        slot.snapshot(track, streaming)
                    };
                    self.emit_state(&state);
                }
                CaptureRead::Suspended => {
                    if track == AudioTrack::System {
                        self.far_end_ref.lock().expect("far-end ref lock").deactivate();
                    }
                    self.mark_suspended(track, true);
                    if last_suspended_emit.elapsed() >= Duration::from_millis(120) {
                        last_suspended_emit = Instant::now();
                        let mode = if self.streaming_allowed.load(Ordering::Acquire) {
                            TrackMode::Streaming
                        } else {
                            TrackMode::LocalPreview
                        };
                        self.emit_level(&AudioLevel {
                            track,
                            rms: 0.0,
                            peak: 0.0,
                            bands: [0.0; NUM_SPECTRUM_BANDS],
                            mode,
                            suspended: true,
                        });
                    }
                }
                CaptureRead::Eof | CaptureRead::Error(_) => {
                    if track == AudioTrack::System {
                        self.far_end_ref.lock().expect("far-end ref lock").deactivate();
                    }
                    if stop.load(Ordering::Acquire) {
                        break;
                    }
                    // Automatic recovery + fallback to "default" on device disconnect / Bluetooth switch.
                    stream.stop();
                    ring.clear();
                    let sleep_until = Instant::now() + Duration::from_millis(reconnect_delay_ms);
                    reconnect_delay_ms = (reconnect_delay_ms * 2).min(3_000);
                    while Instant::now() < sleep_until {
                        if stop.load(Ordering::Acquire) {
                            return;
                        }
                        thread::sleep(Duration::from_millis(50));
                    }

                    let selected = {
                        let inner = self.inner.lock().expect("audio manager lock");
                        inner.slot(track).selected_device_id.clone()
                    };
                    let reopened = self.backend.open_capture(track, &selected).or_else(|_| {
                        self.backend
                            .open_capture(track, DEFAULT_DEVICE_ID)
                            .map(|s| {
                                let mut inner = self.inner.lock().expect("audio manager lock");
                                let slot = inner.slot_mut(track);
                                slot.selected_device_id = DEFAULT_DEVICE_ID.to_owned();
                                slot.fallback_active = true;
                                s
                            })
                    });
                    match reopened {
                        Ok(new_stream) => {
                            let resolved = new_stream.resolved_device_id().to_owned();
                            dsp.reconfigure(new_stream.format());
                            stream = new_stream;
                            let state = {
                                let mut inner = self.inner.lock().expect("audio manager lock");
                                let streaming = self.streaming_allowed.load(Ordering::Acquire);
                                let slot = inner.slot_mut(track);
                                slot.resolved_device_id = Some(resolved);
                                slot.last_error = None;
                                slot.snapshot(track, streaming)
                            };
                            self.emit_state(&state);
                        }
                        Err(err) => {
                            let state = {
                                let mut inner = self.inner.lock().expect("audio manager lock");
                                let streaming = self.streaming_allowed.load(Ordering::Acquire);
                                let slot = inner.slot_mut(track);
                                slot.last_error = Some(err);
                                slot.snapshot(track, streaming)
                            };
                            self.emit_state(&state);
                            // Keep retrying until user stops or device returns.
                            stream = Box::new(DeadStream(dsp_default_format()));
                        }
                    }
                }
            }
        }
        stream.stop();
        if track == AudioTrack::System {
            self.far_end_ref.lock().expect("far-end ref lock").deactivate();
        }
    }

    fn mark_suspended(&self, track: AudioTrack, suspended: bool) {
        let changed = {
            let mut inner = self.inner.lock().expect("audio manager lock");
            let streaming = self.streaming_allowed.load(Ordering::Acquire);
            let slot = inner.slot_mut(track);
            if slot.suspended == suspended {
                None
            } else {
                slot.suspended = suspended;
                Some(slot.snapshot(track, streaming))
            }
        };
        if let Some(state) = changed {
            self.emit_state(&state);
        }
    }
}

fn dsp_default_format() -> InputFormat {
    InputFormat::PCM_16K_MONO
}

struct DeadStream(InputFormat);
impl CaptureStream for DeadStream {
    fn format(&self) -> InputFormat {
        self.0
    }
    fn resolved_device_id(&self) -> &str {
        ""
    }
    fn read_chunk(&mut self, _buf: &mut [u8], _stop: &AtomicBool) -> CaptureRead {
        CaptureRead::Error("Устройство недоступно.".into())
    }
    fn stop(&mut self) {}
}

pub fn virtual_default_device() -> AudioDevice {
    AudioDevice {
        id: DEFAULT_DEVICE_ID.to_owned(),
        label: DEFAULT_DEVICE_LABEL.to_owned(),
        is_default: true,
        is_virtual: true,
        available: true,
    }
}

fn prepend_virtual_default(mut devices: Vec<AudioDevice>) -> Vec<AudioDevice> {
    devices.retain(|d| d.id != DEFAULT_DEVICE_ID);
    let mut out = Vec::with_capacity(devices.len() + 1);
    out.push(virtual_default_device());
    out.extend(devices);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    struct MockStream {
        device_id: String,
        suspended: bool,
        reads: usize,
    }

    impl CaptureStream for MockStream {
        fn format(&self) -> InputFormat {
            InputFormat::PCM_16K_MONO
        }
        fn resolved_device_id(&self) -> &str {
            &self.device_id
        }
        fn read_chunk(&mut self, buf: &mut [u8], stop: &AtomicBool) -> CaptureRead {
            if stop.load(Ordering::Acquire) {
                return CaptureRead::Eof;
            }
            if self.suspended {
                thread::sleep(Duration::from_millis(15));
                return CaptureRead::Suspended;
            }
            // Generate 20 ms (640 bytes) of 1 kHz tone at 16 kHz.
            let n = FRAME_BYTES.min(buf.len());
            for i in 0..(n / 2) {
                let sample = (((self.reads * 320 + i) as f32 * 0.4).sin() * 12000.0) as i16;
                let b = sample.to_le_bytes();
                buf[i * 2] = b[0];
                buf[i * 2 + 1] = b[1];
            }
            self.reads += 1;
            thread::sleep(Duration::from_millis(5));
            CaptureRead::Data(n)
        }
        fn stop(&mut self) {}
    }

    struct MockBackend {
        devices: Mutex<AudioDeviceList>,
        suspended: AtomicBool,
    }

    impl MockBackend {
        fn new() -> Self {
            Self {
                devices: Mutex::new(AudioDeviceList {
                    microphone: vec![
                        AudioDevice {
                            id: "mic-1".into(),
                            label: "USB Mic".into(),
                            is_default: true,
                            is_virtual: false,
                            available: true,
                        },
                        AudioDevice {
                            id: "mic-2".into(),
                            label: "Headset Mic".into(),
                            is_default: false,
                            is_virtual: false,
                            available: true,
                        },
                    ],
                    system: vec![AudioDevice {
                        id: "sys-1.monitor".into(),
                        label: "HDMI Monitor".into(),
                        is_default: true,
                        is_virtual: false,
                        available: true,
                    }],
                    backend: AudioBackendKind::PipeWire,
                }),
                suspended: AtomicBool::new(false),
            }
        }
    }

    impl AudioBackend for MockBackend {
        fn kind(&self) -> AudioBackendKind {
            AudioBackendKind::PipeWire
        }
        fn list_devices(&self) -> Result<AudioDeviceList, String> {
            Ok(self.devices.lock().unwrap().clone())
        }
        fn open_capture(&self, _track: AudioTrack, device_id: &str) -> Result<Box<dyn CaptureStream>, String> {
            let resolved = if device_id == DEFAULT_DEVICE_ID {
                "mic-1".to_owned()
            } else {
                device_id.to_owned()
            };
            Ok(Box::new(MockStream {
                device_id: resolved,
                suspended: self.suspended.load(Ordering::Acquire),
                reads: 0,
            }))
        }
        fn start_hotplug_watcher(&self, _on_change: Box<dyn Fn() + Send + Sync>) -> Option<HotplugHandle> {
            None
        }
    }

    struct CountingSink {
        frames: AtomicUsize,
    }

    impl PcmFrameSink for CountingSink {
        fn send_frame(&self, _track: AudioTrack, _pcm: &[u8; FRAME_BYTES]) -> bool {
            self.frames.fetch_add(1, Ordering::Relaxed);
            true
        }
    }

    struct RecordingObserver {
        levels: Mutex<Vec<AudioLevel>>,
        states: Mutex<Vec<TrackState>>,
    }

    impl AudioEventObserver for RecordingObserver {
        fn on_devices_changed(&self, _devices: &AudioDeviceList) {}
        fn on_state_changed(&self, state: &TrackState) {
            self.states.lock().unwrap().push(state.clone());
        }
        fn on_level(&self, level: &AudioLevel) {
            self.levels.lock().unwrap().push(level.clone());
        }
    }

    #[test]
    fn local_preview_sends_zero_pcm_then_seamlessly_transitions_to_streaming() {
        let backend = Arc::new(MockBackend::new());
        let sink = Arc::new(CountingSink {
            frames: AtomicUsize::new(0),
        });
        let observer = Arc::new(RecordingObserver {
            levels: Mutex::new(Vec::new()),
            states: Mutex::new(Vec::new()),
        });
        let mgr = AudioManager::new(backend, sink.clone());
        mgr.set_observer(observer.clone());

        let state = mgr.set_enabled(AudioTrack::Microphone, true).unwrap();
        assert_eq!(state.mode, TrackMode::LocalPreview);

        // Wait for live levels in LocalPreview.
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && observer.levels.lock().unwrap().is_empty() {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(!observer.levels.lock().unwrap().is_empty());
        assert_eq!(sink.frames.load(Ordering::Relaxed), 0, "LocalPreview must send 0 PCM bytes");

        // Seamless transition to Streaming without restarting capture.
        mgr.set_streaming_allowed(true);
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && sink.frames.load(Ordering::Relaxed) == 0 {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(sink.frames.load(Ordering::Relaxed) > 0, "Streaming must forward PCM frames");
        assert_eq!(mgr.status().microphone.mode, TrackMode::Streaming);

        // Transition back to LocalPreview stops PCM transmission.
        mgr.set_streaming_allowed(false);
        let after_stop = sink.frames.load(Ordering::Relaxed);
        thread::sleep(Duration::from_millis(60));
        assert!(
            sink.frames.load(Ordering::Relaxed) <= after_stop + 1,
            "PCM frames must stop after streaming is revoked"
        );
        mgr.close();
    }

    #[test]
    fn hotplug_removal_falls_back_to_default_and_supports_on_the_fly_switch() {
        let backend = Arc::new(MockBackend::new());
        let sink = Arc::new(CountingSink {
            frames: AtomicUsize::new(0),
        });
        let mgr = AudioManager::new(backend.clone(), sink);

        mgr.set_enabled(AudioTrack::Microphone, true).unwrap();
        let switched = mgr
            .select_device(AudioTrack::Microphone, "mic-2".into())
            .unwrap();
        assert_eq!(switched.selected_device_id, "mic-2");
        assert_eq!(switched.mode, TrackMode::LocalPreview);

        // Simulate hot-unplug of mic-2.
        backend.devices.lock().unwrap().microphone.retain(|d| d.id != "mic-2");
        mgr.handle_hotplug_event();

        let status = mgr.status();
        assert_eq!(status.microphone.selected_device_id, DEFAULT_DEVICE_ID);
        assert!(status.microphone.fallback_active);
        assert_eq!(status.microphone.mode, TrackMode::LocalPreview);
        mgr.close();
    }

    #[test]
    fn suspended_sink_emits_zero_level_without_error() {
        let backend = Arc::new(MockBackend::new());
        backend.suspended.store(true, Ordering::Release);
        let sink = Arc::new(CountingSink {
            frames: AtomicUsize::new(0),
        });
        let observer = Arc::new(RecordingObserver {
            levels: Mutex::new(Vec::new()),
            states: Mutex::new(Vec::new()),
        });
        let mgr = AudioManager::new(backend, sink);
        mgr.set_observer(observer.clone());

        mgr.set_enabled(AudioTrack::System, true).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && observer.levels.lock().unwrap().is_empty() {
            thread::sleep(Duration::from_millis(20));
        }
        let levels = observer.levels.lock().unwrap();
        assert!(!levels.is_empty());
        assert!(levels[0].suspended);
        assert_eq!(levels[0].peak, 0.0);
        assert!(mgr.status().system.last_error.is_none());
        mgr.close();
    }

    #[test]
    fn stale_or_inactive_system_reference_never_alters_microphone_frames() {
        let mut far_buf = FarEndReferenceBuffer::new();
        let mut reader = MicFarEndReader::default();
        let t0 = Instant::now();

        // Inactive buffer -> Inactive fetch.
        assert!(matches!(reader.next_for_mic(&far_buf, t0), FarEndFetch::Inactive));

        // Active push -> fresh within 350 ms, stale after >350 ms.
        let mut ref_frame = [0u8; FRAME_BYTES];
        ref_frame[0] = 42;
        far_buf.push_frame(ref_frame, t0);
        assert!(matches!(
            reader.next_for_mic(&far_buf, t0 + Duration::from_millis(20)),
            FarEndFetch::Frames { .. }
        ));
        assert!(matches!(
            reader.next_for_mic(&far_buf, t0 + Duration::from_millis(FAR_END_FRESHNESS_MS + 50)),
            FarEndFetch::Inactive
        ));
    }
}
