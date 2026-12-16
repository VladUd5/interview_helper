#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod camera;
mod input;
mod privacy;
mod sidecar;
mod snapshot;

use base64::{engine::general_purpose::STANDARD, Engine};
use privacy::{State, Status};
use serde::Serialize;
use serde_json::Value;
use sidecar::{Failure, Operation, Sidecar};
use std::{
    fs,
    process::Command,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{
    ipc::Channel, path::BaseDirectory, Emitter, LogicalSize, Manager, PhysicalSize, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

const WINDOW: &str = "main";
const WIDTH: f64 = 540.0;
const COMPACT: f64 = 458.0;
const EXPANDED_WIDTH: f64 = 800.0;
const EXPANDED: f64 = 636.0;
const MIN_HEIGHT: f64 = 390.0;
const FIT_HEIGHT_TOLERANCE: f64 = 8.0;

#[derive(Default)]
struct WindowMode(Mutex<Mode>);

#[derive(Clone, Copy, Default, Serialize)]
struct Mode {
    expanded: bool,
    revision: u64,
}

#[derive(Default)]
struct FocusFitTickets(Mutex<FitTicketState>);

#[derive(Default)]
struct FitTicketState {
    latest: u64,
    cancelled_through: u64,
}

impl FocusFitTickets {
    fn seed(&self) -> u64 {
        let state = self.0.lock().expect("fit ticket lock");
        state.latest.max(state.cancelled_through)
    }

    fn reserve(&self, ticket: u64) -> bool {
        let mut state = self.0.lock().expect("fit ticket lock");
        if ticket <= state.latest.max(state.cancelled_through) {
            return false;
        }
        state.latest = ticket;
        true
    }

    fn is_current(&self, ticket: u64) -> bool {
        let state = self.0.lock().expect("fit ticket lock");
        ticket == state.latest && ticket > state.cancelled_through
    }

    fn cancel(&self, ticket: u64) {
        let mut state = self.0.lock().expect("fit ticket lock");
        state.cancelled_through = state.cancelled_through.max(ticket);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitialState {
    #[serde(flatten)]
    privacy: State,
    mode_revision: u64,
    fit_ticket: u64,
    app_version: &'static str,
}

#[derive(Clone)]
struct Host {
    inner: Arc<Mutex<Inner>>,
    checking: Arc<tokio::sync::Mutex<()>>,
}

struct Inner {
    privacy: State,
    runtime: Option<Arc<Sidecar>>,
    backoff: sidecar::RestartBackoff,
    restarting: bool,
    active_meeting: Option<(String, u64)>,
    capture_allowed: bool,
    selection: Option<snapshot::Selection>,
    attachment: Option<Attachment>,
    next_attachment: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SidecarStatus {
    state: &'static str,
    generation: u64,
    attempt: u32,
    message: String,
}

struct Attachment {
    id: u64,
    meeting_id: String,
    epoch: u64,
    expires: Instant,
    expires_unix_ms: u64,
    bytes: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    id: u64,
    data_url: Option<String>,
}

impl Inner {
    fn can_capture(&self, args: &Value) -> bool {
        self.capture_allowed && self.active_meeting.as_ref().is_some_and(|(id, epoch)| {
            args.get("meetingId").and_then(Value::as_str) == Some(id.as_str())
                && args.get("expectedEpoch").and_then(Value::as_u64) == Some(*epoch)
        })
    }

    fn clear_media(&mut self) -> Option<snapshot::Selection> {
        self.active_meeting = None;
        self.capture_allowed = false;
        self.attachment = None;
        self.selection.take()
    }

    fn set_active(&mut self, value: &Value) -> Option<snapshot::Selection> {
        let id = value.get("meetingId").and_then(Value::as_str);
        let live = value
            .get("canContinue")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let epoch = value.get("epoch").and_then(Value::as_u64);
        let active = id.zip(epoch).filter(|_| live).map(|(id, epoch)| (id.to_owned(), epoch));
        if active == self.active_meeting {
            return None;
        }
        let selection = self.clear_media();
        self.active_meeting = active;
        selection
    }
}

impl Host {
    fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                privacy: State {
                    status: Status::Checking,
                    generation: 0,
                },
                runtime: None,
                backoff: sidecar::RestartBackoff::new(),
                restarting: false,
                active_meeting: None,
                capture_allowed: false,
                selection: None,
                attachment: None,
                next_attachment: 1,
            })),
            checking: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    fn state(&self) -> State {
        self.inner.lock().expect("host lock").privacy
    }

    fn authorized(&self, generation: u64) -> bool {
        self.state().allows_account(generation)
    }

    fn publish_privacy(&self, window: &WebviewWindow, previous: State, status: Status) -> State {
        let (state, runtime, selection) = {
            let mut inner = self.inner.lock().expect("host lock");
            if inner.privacy.generation != previous.generation || previous.status == status {
                return inner.privacy;
            }
            inner.privacy = State { status, generation: previous.generation + 1 };
            inner.backoff.reset();
            inner.restarting = false;
            let runtime = inner.runtime.take();
            let selection = inner.clear_media();
            (inner.privacy, runtime, selection)
        };
        let _ = window.emit("privacy-state", state);
        if let Some(selection) = selection {
            tauri::async_runtime::spawn_blocking(move || snapshot::cancel(&selection));
        }
        if let Some(runtime) = runtime {
            tauri::async_runtime::spawn_blocking(move || runtime.stop());
        }
        if !state.allows_account(state.generation) {
            let camera = window.state::<camera::Host>().inner().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = camera.stop();
            });
        }
        state
    }

    async fn inspect(&self, window: &WebviewWindow, apply: bool, expected: Option<u64>) -> State {
        let _single = self.checking.lock().await;
        let mut previous = {
            let mut inner = self.inner.lock().expect("host lock");
            if inner.attachment.as_ref().is_some_and(|draft| draft.expires <= Instant::now()) {
                inner.attachment = None;
            }
            inner.privacy
        };
        if expected.is_some_and(|generation| generation != previous.generation) {
            return previous;
        }
        if !apply && previous.status != Status::Verified {
            return previous;
        }
        let was_verified = matches!(previous.status, Status::Verified | Status::Lost);
        if apply && previous.status != Status::Checking {
            previous = self.publish_privacy(window, previous, Status::Checking);
        }
        let mut valid = privacy::inspect(window, apply).await;
        if apply && expected.is_none() {
            // GTK mapping/WM registration is asynchronous; don't publish a
            // failure the user can accept while startup retries are pending.
            for _ in 0..4 {
                if valid || self.state().generation != previous.generation { break; }
                tokio::time::sleep(Duration::from_millis(150)).await;
                valid = privacy::inspect(window, true).await;
            }
        }
        let next = if valid {
            Status::Verified
        } else if was_verified {
            Status::Lost
        } else {
            Status::Unsupported
        };
        self.publish_privacy(window, previous, next)
    }

    fn close(&self) {
        let (runtime, selection) = {
            let mut inner = self.inner.lock().expect("host lock");
            inner.privacy.status = Status::Lost;
            inner.privacy.generation += 1;
            (inner.runtime.take(), inner.clear_media())
        };
        if let Some(selection) = selection {
            snapshot::cancel(&selection);
        }
        if let Some(runtime) = runtime {
            runtime.stop();
        }
    }
}

#[tauri::command]
fn privacy_state(
    host: tauri::State<'_, Host>,
    mode: tauri::State<'_, WindowMode>,
    tickets: tauri::State<'_, FocusFitTickets>,
) -> InitialState {
    let mode_revision = mode.0.lock().expect("window mode lock").revision;
    InitialState {
        privacy: host.state(),
        mode_revision,
        fit_ticket: tickets.seed(),
        app_version: env!("CARGO_PKG_VERSION"),
    }
}

#[tauri::command]
async fn retry_privacy(window: WebviewWindow, host: tauri::State<'_, Host>, generation: u64) -> Result<State, ()> {
    let state = host.inspect(&window, true, Some(generation)).await;
    let input = window.app_handle().state::<input::Host>().inner().clone();
    input.inspect(&window).await;
    Ok(state)
}

#[tauri::command]
async fn accept_visible_window(window: WebviewWindow, host: tauri::State<'_, Host>, generation: u64) -> Result<State, Failure> {
    let _single = host.checking.lock().await;
    let previous = host.state();
    if previous.accept_visible(generation).is_none() {
        return Err(Failure::new("conflict", "Состояние окна изменилось. Проверьте результат ещё раз."));
    }
    let state = host.publish_privacy(&window, previous, Status::Visible);
    if state.status != Status::Visible || state.generation != generation + 1 {
        return Err(Failure::new("conflict", "Окно уже закрывается."));
    }
    Ok(state)
}

#[tauri::command]
fn input_state(input: tauri::State<'_, input::Host>) -> input::State {
    input.state()
}

fn resolve_core_origin(app: &tauri::AppHandle) -> Result<(String, String), String> {
    let packaged_origin = app.path().resolve("runtime/core-origin", BaseDirectory::Resource).ok()
        .and_then(|path| fs::read_to_string(path).ok());
    let (mode, packaged_url) = packaged_origin.as_deref().and_then(|source| {
        let mut lines = source.lines();
        Some((lines.next()?, lines.next()?))
    }).unwrap_or(("development", "http://127.0.0.1:8090"));
    let packaged = matches!(mode, "beta" | "commercial");
    let configured = if packaged { packaged_url.to_owned() }
        else { std::env::var("IA_DESKTOP_CORE_URL").unwrap_or_else(|_| packaged_url.to_owned()) };
    let (scheme, remainder) = configured.trim().split_once("://").ok_or("Адрес кабинета не настроен")?;
    if scheme != "https" && (packaged || scheme != "http") { return Err("Адрес кабинета не поддерживается".into()); }
    let authority = remainder.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || !authority.bytes().all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b)) {
        return Err("Адрес кабинета не поддерживается".into());
    }
    Ok((scheme.to_owned(), authority.to_owned()))
}

fn spawn_browser_url(url: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    let result = Command::new("xdg-open").arg(url).spawn();
    #[cfg(target_os = "macos")]
    let result = Command::new("open").arg(url).spawn();
    #[cfg(target_os = "windows")]
    let result = Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn();
    let mut child = result.map_err(|_| "Не удалось открыть браузер".to_string())?;
    // The browser launcher is not part of our lifecycle, but its child still needs reaping.
    std::thread::spawn(move || { let _ = child.wait(); });
    Ok(())
}

#[tauri::command]
fn open_cabinet(app: tauri::AppHandle, section: String) -> Result<(), String> {
    let fragment = match section.as_str() {
        "register" => "",
        "history" => "#history",
        "documents" => "#documents",
        "settings" => "#settings",
        "practice" => "#practice",
        "privacy" => "#privacy",
        "billing" => "#billing",
        _ => return Err("Раздел кабинета не поддерживается".into()),
    };
    let (scheme, authority) = resolve_core_origin(&app)?;
    let url = format!("{scheme}://{authority}/cabinet/{fragment}");
    spawn_browser_url(&url)
}

#[tauri::command]
fn browser_login_url(app: tauri::AppHandle, host: tauri::State<'_, Host>, generation: u64, handoff_id: String) -> Result<String, String> {
    if !host.authorized(generation) {
        return Err("Состояние защиты окна изменилось".into());
    }
    let trimmed = handoff_id.trim();
    if trimmed.len() != 36 || !trimmed.bytes().enumerate().all(|(index, byte)| {
        if matches!(index, 8 | 13 | 18 | 23) { byte == b'-' } else { byte.is_ascii_hexdigit() }
    }) {
        return Err("Некорректный идентификатор входа".into());
    }
    let (scheme, authority) = resolve_core_origin(&app)?;
    Ok(format!("{scheme}://{authority}/cabinet/?desktop_handoff={trimmed}"))
}

#[tauri::command]
fn open_browser_login(app: tauri::AppHandle, host: tauri::State<'_, Host>, generation: u64, handoff_id: String) -> Result<(), String> {
    spawn_browser_url(&browser_login_url(app, host, generation, handoff_id)?)
}

#[tauri::command]
fn open_download_page(app: tauri::AppHandle) -> Result<(), String> {
    let (scheme, authority) = resolve_core_origin(&app)?;
    let url = format!("{scheme}://{authority}/download");
    spawn_browser_url(&url)
}

#[tauri::command]
async fn set_click_through(
    window: WebviewWindow,
    input: tauri::State<'_, input::Host>,
    enabled: bool,
) -> Result<input::State, Failure> {
    input.set(&window, Some(enabled)).await
}

#[tauri::command]
async fn operate(
    window: WebviewWindow,
    host: tauri::State<'_, Host>,
    generation: u64,
    op: Operation,
    mut args: Value,
    partial: Channel<Value>,
) -> Result<Value, Failure> {
    let host = host.inner().clone();
    let no_privacy = || Failure::new("privacy-unavailable", "Защита окна недоступна.");
    let runtime = {
        let mut inner = host.inner.lock().expect("host lock");
        if !inner.privacy.allows_account(generation) {
            return Err(no_privacy());
        }
        if matches!(op, Operation::Start | Operation::Resume | Operation::AuthorizeCapture)
            && args.get("permittedUse").and_then(Value::as_bool) != Some(true)
        {
            return Err(Failure::new("permission-required", "Подтвердите разрешённое использование перед встречей."));
        }
        if matches!(op, Operation::AudioStart) && !inner.can_capture(&args) {
            return Err(Failure::new("permission-required", "Подтвердите разрешённое использование перед включением звука."));
        }
        if matches!(op, Operation::AskImage) {
            if inner.privacy.status != Status::Verified || !inner.can_capture(&args) {
                return Err(attachment_unavailable());
            }
            let args = args.as_object_mut().ok_or_else(attachment_unavailable)?;
            let id = args.remove("attachmentId").and_then(|value| value.as_u64());
            let meeting_id = args.get("meetingId").and_then(Value::as_str);
            let epoch = args.get("expectedEpoch").and_then(Value::as_u64);
            let attachment = inner
                .attachment
                .take()
                .filter(|attachment| {
                    id == Some(attachment.id)
                        && meeting_id == Some(attachment.meeting_id.as_str())
                        && epoch == Some(attachment.epoch)
                        && attachment.expires > Instant::now()
                })
                .ok_or_else(attachment_unavailable)?;
            args.insert(
                "imageBase64".into(),
                Value::String(STANDARD.encode(attachment.bytes)),
            );
            args.insert("mime".into(), Value::String("image/png".into()));
            args.insert("previewExpiresAtUnixMs".into(), Value::from(attachment.expires_unix_ms));
        }
        if inner.runtime.is_none() {
            let directory = window
                .path()
                .resolve("runtime", BaseDirectory::Resource)
                .map_err(|_| Failure::new("runtime-unavailable", "Локальный клиент не найден."))?;
            let started = spawn_managed_sidecar(&host, &window, generation, &directory)?;
            inner.backoff.mark_started();
            inner.runtime = Some(started);
        }
        inner.runtime.as_ref().expect("runtime initialized").clone()
    };
    let active = host.clone();
    let worker = runtime.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        worker.request(op, args, move |value| {
            if active.authorized(generation) {
                let _ = partial.send(value);
            }
        })
    })
    .await
    .map_err(|_| Failure::new("runtime-unavailable", "Локальный клиент отключился."))?;
    let (selection, failed_runtime) = {
        let mut inner = host.inner.lock().expect("host lock");
        if !inner.privacy.allows_account(generation) {
            return Err(no_privacy());
        }
        match &result {
            Ok(value) if matches!(op, Operation::Active) => (
                inner.set_active(value.get("meeting").unwrap_or(&Value::Null)),
                None,
            ),
            Ok(value) if matches!(op, Operation::Start | Operation::Resume) => {
                let selection = inner.set_active(value);
                inner.capture_allowed = inner.active_meeting.is_some();
                (selection, None)
            }
            Ok(value) if matches!(op, Operation::AuthorizeCapture) => {
                let scope = value.get("meetingId").and_then(Value::as_str)
                    .zip(value.get("epoch").and_then(Value::as_u64));
                let active = inner.active_meeting.as_ref().map(|(id, epoch)| (id.as_str(), *epoch));
                if scope.is_none() || scope != active {
                    return Err(Failure::new("conflict", "Состояние встречи изменилось. Повторите проверку."));
                }
                inner.capture_allowed = true;
                (None, None)
            }
            Ok(_) if matches!(op, Operation::End | Operation::SignOut) => {
                (inner.clear_media(), None)
            }
            Err(error)
                if matches!(error.code.as_str(), "runtime-unavailable" | "unauthorized" | "forbidden")
                    && inner
                        .runtime
                        .as_ref()
                        .is_some_and(|current| Arc::ptr_eq(current, &runtime)) =>
            {
                (inner.clear_media(), inner.runtime.take())
            }
            _ => (None, None),
        }
    };
    if let Some(selection) = selection {
        tauri::async_runtime::spawn_blocking(move || snapshot::cancel(&selection));
    }
    if let Some(runtime) = failed_runtime {
        tauri::async_runtime::spawn_blocking(move || runtime.stop());
    }
    result
}

fn spawn_managed_sidecar(
    host: &Host,
    window: &WebviewWindow,
    generation: u64,
    directory: &std::path::Path,
) -> Result<Arc<Sidecar>, Failure> {
    let host_cb = host.clone();
    let window_cb = window.clone();
    let dir_cb = directory.to_path_buf();
    let on_exit: sidecar::ExitHook = Arc::new(move || {
        schedule_sidecar_restart(host_cb.clone(), window_cb.clone(), generation, dir_cb.clone());
    });
    Ok(Arc::new(Sidecar::start_with_exit_hook(directory, Some(on_exit))?))
}

fn schedule_sidecar_restart(
    host: Host,
    window: WebviewWindow,
    generation: u64,
    directory: std::path::PathBuf,
) {
    let (plan, selection) = {
        let mut inner = host.inner.lock().expect("host lock");
        if !inner.privacy.allows_account(generation) {
            return;
        }
        if inner.restarting {
            return;
        }
        if inner.runtime.as_ref().is_some_and(|rt| rt.is_alive()) {
            return;
        }
        inner.runtime = None;
        let selection = inner.clear_media();
        let next = inner.backoff.next_delay();
        if next.is_some() {
            inner.restarting = true;
        }
        (next, selection)
    };
    if let Some(selection) = selection {
        tauri::async_runtime::spawn_blocking(move || snapshot::cancel(&selection));
    }

    let Some((attempt, delay)) = plan else {
        let _ = window.emit(
            "sidecar-status",
            SidecarStatus {
                state: "failed",
                generation,
                attempt: 0,
                message: "Локальный клиент отключился. Перезапустите приложение.".into(),
            },
        );
        return;
    };

    let _ = window.emit(
        "sidecar-status",
        SidecarStatus {
            state: "restarting",
            generation,
            attempt,
            message: format!("Восстанавливаем локальный клиент (попытка {attempt})…"),
        },
    );

    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay).await;
        if !host.authorized(generation) {
            return;
        }
        let host_spawn = host.clone();
        let window_spawn = window.clone();
        let dir_spawn = directory.clone();
        let started = tauri::async_runtime::spawn_blocking(move || {
            spawn_managed_sidecar(&host_spawn, &window_spawn, generation, &dir_spawn)
        })
        .await;

        let mut retry = false;
        let mut stale_runtime = None;
        {
            let mut inner = host.inner.lock().expect("host lock");
            if inner.privacy.generation == generation {
                inner.restarting = false;
            }
            if !inner.privacy.allows_account(generation) || inner.runtime.is_some()
            {
                if let Ok(Ok(rt)) = started {
                    stale_runtime = Some(rt);
                }
            } else {
                match started {
                    Ok(Ok(rt)) => {
                        inner.backoff.mark_started();
                        inner.runtime = Some(rt);
                        let _ = window.emit(
                            "sidecar-status",
                            SidecarStatus {
                                state: "ready",
                                generation,
                                attempt,
                                message: String::new(),
                            },
                        );
                    }
                    _ => {
                        retry = true;
                    }
                }
            }
        }
        if let Some(rt) = stale_runtime {
            tauri::async_runtime::spawn_blocking(move || rt.stop());
        }
        if retry {
            schedule_sidecar_restart(host, window, generation, directory);
        }
    });
}

fn attachment_unavailable() -> Failure {
    Failure::new(
        "attachment-unavailable",
        "Снимок недоступен. Выберите область снова.",
    )
}

#[tauri::command]
async fn capture_preview(
    window: WebviewWindow,
    host: tauri::State<'_, Host>,
    generation: u64,
    meeting_id: String,
    expected_epoch: u64,
    as_attachment: bool,
) -> Result<Preview, Failure> {
    let active = Some((meeting_id.clone(), expected_epoch));
    let (selection, output) = {
        let mut inner = host.inner.lock().expect("host lock");
        if inner.privacy.status != Status::Verified
            || inner.privacy.generation != generation
            || !inner.capture_allowed
            || inner.active_meeting != active
            || inner.selection.is_some()
        {
            return Err(attachment_unavailable());
        }
        inner.attachment = None;
        let (selection, output) = snapshot::start(&window, as_attachment)?;
        inner.selection = Some(selection.clone());
        (selection, output)
    };
    let current = selection.clone();
    let result =
        tauri::async_runtime::spawn_blocking(move || snapshot::finish(&current, output)).await;
    let mut inner = host.inner.lock().expect("host lock");
    if !inner
        .selection
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, &selection))
    {
        return Err(attachment_unavailable());
    }
    inner.selection = None;
    if inner.privacy.status != Status::Verified
        || inner.privacy.generation != generation
        || !inner.capture_allowed
        || inner.active_meeting != active
    {
        return Err(attachment_unavailable());
    }
    let bytes = result.map_err(|_| attachment_unavailable())??;
    let id = inner.next_attachment;
    inner.next_attachment += 1;
    let data_url = as_attachment.then(|| format!("data:image/png;base64,{}", STANDARD.encode(&bytes)));
    inner.attachment = Some(Attachment {
        id,
        meeting_id,
        epoch: expected_epoch,
        bytes,
        expires: Instant::now() + snapshot::LIFETIME,
        expires_unix_ms: (SystemTime::now() + snapshot::LIFETIME).duration_since(UNIX_EPOCH)
            .map_err(|_| attachment_unavailable())?.as_millis() as u64,
    });
    Ok(Preview { id, data_url })
}

#[tauri::command]
fn clear_attachment(host: tauri::State<'_, Host>, generation: u64, attachment_id: u64) {
    let mut inner = host.inner.lock().expect("host lock");
    if inner.privacy.generation == generation &&
        inner.attachment.as_ref().is_some_and(|attachment| attachment.id == attachment_id) {
        inner.attachment = None;
    }
}

fn apply_window_mode(window: &WebviewWindow, expanded: Option<bool>) -> tauri::Result<Mode> {
    let mode = window.state::<WindowMode>();
    let current = *mode.0.lock().expect("window mode lock");
    let expanded = expanded.unwrap_or(!current.expanded);
    let mut size = if expanded {
        LogicalSize::new(EXPANDED_WIDTH, EXPANDED)
    } else {
        LogicalSize::new(WIDTH, COMPACT)
    };
    if let Some(monitor) = window.current_monitor()? {
        let available = monitor.work_area().size.to_logical::<f64>(monitor.scale_factor());
        size.width = size.width.min(available.width);
        size.height = size.height.min(available.height);
    }
    window.set_size(size)?;
    let next = Mode {
        expanded,
        revision: current.revision + 1,
    };
    *mode.0.lock().expect("window mode lock") = next;
    let _ = window.emit("window-mode", next);
    Ok(next)
}

async fn on_window_thread<T: Send + 'static>(
    window: WebviewWindow,
    action: impl FnOnce(&WebviewWindow) -> tauri::Result<T> + Send + 'static,
) -> tauri::Result<T> {
    let native = window.clone();
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    window.run_on_main_thread(move || {
        let _ = sender.try_send(action(&native));
    })?;
    receiver.recv().await.ok_or(tauri::Error::FailedToReceiveMessage)?
}

#[tauri::command]
async fn toggle_mode(window: WebviewWindow, expanded: Option<bool>) -> tauri::Result<Mode> {
    on_window_thread(window, move |native| apply_window_mode(native, expanded)).await
}

fn fit_height_in_work_area(
    requested: f64,
    baseline: f64,
    scale: f64,
    work_area: std::ops::Range<i64>,
    window_top: i32,
    frame_height: u32,
) -> Option<(u32, i64)> {
    if !requested.is_finite() || requested <= 0.0 || !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let top = i64::from(window_top);
    if !work_area.contains(&top) {
        return None;
    }
    let available = work_area.end - top - i64::from(frame_height);
    // GTK resizes in whole logical pixels. Round the work-area limit down before
    // converting back to physical pixels so GTK cannot round it past the edge.
    let ceiling = (available as f64 / scale).floor();
    if ceiling < MIN_HEIGHT {
        return None;
    }
    let height = requested.ceil().max(baseline).min(ceiling);
    Some(((height * scale).round() as u32, available))
}

#[tauri::command]
async fn fit_focus_height(
    window: WebviewWindow,
    host: tauri::State<'_, Host>,
    generation: u64,
    mode_revision: u64,
    height: f64,
    ticket: u64,
) -> tauri::Result<()> {
    if window.label() != WINDOW || !window.state::<FocusFitTickets>().reserve(ticket) {
        return Ok(());
    }
    let host = host.inner().clone();
    on_window_thread(window, move |native| {
        let mode = native.state::<WindowMode>();
        let tickets = native.state::<FocusFitTickets>();
        let current = *mode.0.lock().expect("window mode lock");
        if current.revision != mode_revision || !host.authorized(generation) || !tickets.is_current(ticket) {
            return Ok(());
        }
        let Some(monitor) = native.current_monitor()? else {
            return Ok(());
        };
        let work = monitor.work_area();
        let position = native.outer_position()?;
        let inner = native.inner_size()?;
        let frame_height = native.outer_size()?.height.saturating_sub(inner.height);
        let scale = native.scale_factor()?;
        let baseline = if current.expanded { EXPANDED } else { COMPACT };
        let work_top = i64::from(work.position.y);
        let Some((height, available)) = fit_height_in_work_area(
            height,
            baseline,
            scale,
            work_top..work_top + i64::from(work.size.height),
            position.y,
            frame_height,
        ) else {
            return Ok(());
        };
        let changes_height = height != inner.height
            && (f64::from(height.abs_diff(inner.height)) >= FIT_HEIGHT_TOLERANCE * scale
                || i64::from(inner.height) > available);
        if changes_height && host.authorized(generation) && tickets.is_current(ticket) {
            // Keep the existing width and let the window manager keep its position.
            native.set_size(PhysicalSize::new(inner.width, height))?;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
fn cancel_focus_fit(window: WebviewWindow, ticket: u64) {
    if window.label() == WINDOW {
        window.state::<FocusFitTickets>().cancel(ticket);
    }
}

#[tauri::command]
fn camera_status(camera: tauri::State<'_, camera::Host>) -> camera::CameraStatus {
    camera.status()
}

#[tauri::command]
fn camera_start(
    host: tauri::State<'_, Host>,
    camera: tauri::State<'_, camera::Host>,
    config: Option<camera::StartConfig>,
) -> Result<camera::CameraStatus, Failure> {
    if !matches!(host.state().status, Status::Verified | Status::Visible) {
        return Err(Failure::new(
            "privacy-required",
            "Виртуальная камера доступна только после проверки окна.",
        ));
    }
    let config = config.unwrap_or(camera::StartConfig {
        device_path: None,
        width: None,
        height: None,
        fps: None,
        test_pattern: None,
    });
    camera.start(config)
}

#[tauri::command]
fn camera_push_frame(
    host: tauri::State<'_, Host>,
    camera: tauri::State<'_, camera::Host>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), Failure> {
    if !matches!(host.state().status, Status::Verified | Status::Visible) {
        return Err(Failure::new(
            "privacy-required",
            "Виртуальная камера остановлена из-за смены статуса окна.",
        ));
    }
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => camera.push_raw_packet(bytes),
        tauri::ipc::InvokeBody::Json(value) => {
            let width = value
                .get("width")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| Failure::new("invalid-frame", "Отсутствует ширина кадра."))?;
            let height = value
                .get("height")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| Failure::new("invalid-frame", "Отсутствует высота кадра."))?;
            let format = match value.get("format").and_then(Value::as_str).unwrap_or("rgba") {
                "rgba" => camera::InputFrameFormat::Rgba,
                "yuv420" => camera::InputFrameFormat::Yuv420,
                "nv12" => camera::InputFrameFormat::Nv12,
                _ => {
                    return Err(Failure::new(
                        "invalid-frame-format",
                        "Неподдерживаемый формат пикселей.",
                    ));
                }
            };
            let data_base64 = value
                .get("dataBase64")
                .and_then(Value::as_str)
                .ok_or_else(|| Failure::new("invalid-frame", "Отсутствуют данные кадра."))?;
            camera.push_base64_frame(width, height, format, data_base64)
        }
    }
}

#[tauri::command]
fn camera_stop(camera: tauri::State<'_, camera::Host>) -> camera::CameraStatus {
    camera.stop()
}

#[tauri::command]
fn quit(app: tauri::AppHandle) {
    app.exit(0);
}

fn main() {
    tauri::Builder::default()
        .manage(Host::new())
        .manage(camera::Host::new())
        .manage(input::Host::new())
        .manage(WindowMode::default())
        .manage(FocusFitTickets::default())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| {
            let window =
                WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("index.html".into()))
                    .title("Реплика")
                    .inner_size(WIDTH, COMPACT)
                    .min_inner_size(410.0, MIN_HEIGHT)
                    .decorations(false)
                    .transparent(cfg!(not(target_os = "macos")))
                    .always_on_top(true)
                    .on_navigation(|url| {
                        (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                            || (url.scheme() == "http" && url.host_str() == Some("tauri.localhost"))
                    })
                    .on_permission_request({
                        let host = app.state::<Host>().inner().clone();
                        move |_webview, kind| {
                            if matches!(kind, tauri::webview::PermissionKind::Camera)
                                && matches!(host.state().status, Status::Verified | Status::Visible)
                            {
                                tauri::webview::PermissionResponse::Allow
                            } else {
                                tauri::webview::PermissionResponse::Deny
                            }
                        }
                    })
                    .build()?;
            // Each passive X11 grab is scoped to one application shortcut. Never
            // grab the keyboard or subscribe to arbitrary/raw keyboard input.
            let x11 = cfg!(target_os = "linux")
                && std::env::var("XDG_SESSION_TYPE").as_deref() == Ok("x11");
            let mode_registered = x11 && app.global_shortcut()
                .on_shortcut(input::MODE_SHORTCUT, |app, _, event| {
                    if event.state == ShortcutState::Pressed {
                        if let Some(window) = app.get_webview_window(WINDOW) {
                            let native = window.clone();
                            let _ = window.run_on_main_thread(move || {
                                let _ = apply_window_mode(&native, None);
                            });
                        }
                    }
                }).is_ok();
            let click_registered = x11 && app.global_shortcut()
                .on_shortcut(input::CLICK_THROUGH_SHORTCUT, |app, _, event| {
                    if event.state == ShortcutState::Pressed {
                        if let Some(window) = app.get_webview_window(WINDOW) {
                            let input = app.state::<input::Host>().inner().clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = input.set(&window, None).await;
                            });
                        }
                    }
                }).is_ok();
            let input = app.state::<input::Host>().inner().clone();
            input.registered(mode_registered, click_registered);
            let host = app.state::<Host>().inner().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(150)).await;
                host.inspect(&window, true, None).await;
                input.inspect(&window).await;
                loop {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    if window.app_handle().get_webview_window(WINDOW).is_none() {
                        break;
                    }
                    host.inspect(&window, false, None).await;
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            privacy_state,
            retry_privacy,
            accept_visible_window,
            input_state,
            open_cabinet,
            open_browser_login,
            browser_login_url,
            open_download_page,
            set_click_through,
            operate,
            capture_preview,
            clear_attachment,
            toggle_mode,
            fit_focus_height,
            cancel_focus_fit,
            camera_status,
            camera_start,
            camera_push_frame,
            camera_stop,
            quit
        ])
        .build(tauri::generate_context!())
        .expect("cannot start Replika")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<camera::Host>().close();
                app.state::<Host>().close();
            }
        });
}

#[cfg(test)]
mod fit_height_tests {
    use super::*;

    #[test]
    fn keeps_each_mode_baseline_for_short_answers() {
        assert_eq!(fit_height_in_work_area(320.0, COMPACT, 1.0, 0..1080, 100, 0), Some((458, 980)));
        assert_eq!(fit_height_in_work_area(320.0, EXPANDED, 1.0, 0..1080, 100, 0), Some((636, 980)));
    }

    #[test]
    fn caps_height_below_the_window_top_on_a_scaled_monitor() {
        // Physical coordinates, including the desktop origin above the primary
        // monitor, a frame, and an odd pixel we cannot use under GTK at 2x.
        assert_eq!(
            fit_height_in_work_area(950.0, COMPACT, 2.0, -3000..-1401, -2700, 12),
            Some((1286, 1287)),
        );
    }

    #[test]
    fn ignores_impossible_or_invalid_sizes() {
        assert_eq!(fit_height_in_work_area(900.0, COMPACT, 1.0, 20..1080, 700, 0), None);
        assert_eq!(fit_height_in_work_area(900.0, COMPACT, 1.0, 20..1080, -5, 0), None);
        assert_eq!(fit_height_in_work_area(f64::NAN, COMPACT, 1.0, 20..1080, 100, 0), None);
    }

    #[test]
    fn cancellation_works_before_or_after_reserving_without_cancelling_newer_work() {
        let tickets = FocusFitTickets::default();
        assert!(tickets.reserve(1));
        assert!(tickets.is_current(1));
        tickets.cancel(1);
        assert!(!tickets.is_current(1));

        tickets.cancel(2);
        assert!(!tickets.reserve(2));
        assert_eq!(tickets.seed(), 2);

        assert!(tickets.reserve(3));
        tickets.cancel(2);
        assert!(tickets.is_current(3));
        assert!(tickets.reserve(4));
        assert!(!tickets.is_current(3));
        assert_eq!(tickets.seed(), 4);
    }
}

#[cfg(test)]
mod preflight_tests {
    use super::*;

    #[test]
    fn local_capture_permission_does_not_carry_to_another_meeting_or_epoch() {
        let host = Host::new();
        let mut inner = host.inner.lock().expect("host lock");
        let scope = serde_json::json!({"meetingId": "a", "expectedEpoch": 1});
        inner.set_active(&serde_json::json!({"meetingId": "a", "epoch": 1, "canContinue": true}));
        assert!(!inner.can_capture(&scope));
        inner.capture_allowed = true;
        assert!(inner.can_capture(&scope));
        assert!(!inner.can_capture(&serde_json::json!({"meetingId": "b", "expectedEpoch": 1})));
        assert!(!inner.can_capture(&serde_json::json!({"meetingId": "a", "expectedEpoch": 2})));
        inner.set_active(&serde_json::json!({"meetingId": "a", "epoch": 2, "canContinue": true}));
        assert!(!inner.can_capture(&serde_json::json!({"meetingId": "a", "expectedEpoch": 2})));
    }
}
