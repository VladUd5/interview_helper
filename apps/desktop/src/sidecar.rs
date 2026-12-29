use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, BufWriter, Read, Write},
    path::Path,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};

const MAX_RESPONSE_LINE: u64 = 8 * 1024 * 1024;
const BASE_RESTART_DELAY_MS: u64 = 500;
const MAX_RESTART_DELAY_MS: u64 = 15_000;
const MAX_CONSECUTIVE_RESTARTS: u32 = 5;
const STABLE_UPTIME_RESET_SECS: u64 = 30;

pub struct RestartBackoff {
    attempts: u32,
    started_at: Option<Instant>,
}

impl Default for RestartBackoff {
    fn default() -> Self {
        Self::new()
    }
}

impl RestartBackoff {
    pub fn new() -> Self {
        Self {
            attempts: 0,
            started_at: None,
        }
    }

    pub fn mark_started(&mut self) {
        self.started_at = Some(Instant::now());
    }

    pub fn reset(&mut self) {
        self.attempts = 0;
        self.started_at = None;
    }

    pub fn next_delay(&mut self) -> Option<(u32, Duration)> {
        if let Some(started) = self.started_at {
            if started.elapsed() >= Duration::from_secs(STABLE_UPTIME_RESET_SECS) {
                self.attempts = 0;
            }
        }
        if self.attempts >= MAX_CONSECUTIVE_RESTARTS {
            return None;
        }
        let shift = self.attempts.min(10);
        let delay_ms = BASE_RESTART_DELAY_MS
            .saturating_mul(1u64 << shift)
            .min(MAX_RESTART_DELAY_MS);
        self.attempts += 1;
        Some((self.attempts, Duration::from_millis(delay_ms)))
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Operation {
    CheckUpdate,
    RestoreSession,
    BrowserLoginStart,
    BrowserLoginPoll,
    BrowserLoginCancel,
    RequestCode,
    ConfirmCode,
    PasswordLogin,
    SignOut,
    AccountAccess,
    AccountConsent,
    AccountGoal,
    Billing,
    Context,
    Contexts,
    ContextActivate,
    ContextLocal,
    Models,
    ModelsSet,
    DualAnswerSet,
    ReasoningSet,
    History,
    HistoryDetail,
    HistoryDelete,
    HistorySummary,
    HistoryReview,
    HistoryReviewRequest,
    HistoryEvent,
    HistoryTurn,
    HistoryMaterial,
    Summarize,
    Active,
    Start,
    Resume,
    AuthorizeCapture,
    Ask,
    AskLast,
    AskImage,
    SetAuto,
    WatchStart,
    WatchStop,
    End,
    AudioSources,
    AudioLevel,
    AudioStart,
    AudioStop,
}

#[derive(Serialize)]
struct Request<'a> {
    id: &'a str,
    op: Operation,
    args: Value,
}

#[derive(Deserialize)]
struct Response {
    id: String,
    event: Event,
    value: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Event {
    Chunk,
    Result,
    Error,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct Failure {
    pub code: String,
    pub message: String,
}

impl Failure {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    fn transport() -> Self {
        Self::new(
            "runtime-unavailable",
            "Связь с локальным клиентом прервалась.",
        )
    }
}

type Reply = Result<Value, Failure>;
type Requests = Arc<Mutex<Inbox>>;

struct Inbox {
    alive: bool,
    pending: HashMap<String, Pending>,
}

struct Pending {
    reply: Option<mpsc::SyncSender<Reply>>,
    stopped: bool,
    chunk: Box<dyn Fn(Value) + Send>,
    operation: Operation,
    track: Option<String>,
}

pub type ExitHook = Arc<dyn Fn() + Send + Sync>;

pub struct Sidecar {
    child: Mutex<Child>,
    write: Mutex<BufWriter<ChildStdin>>,
    requests: Requests,
    next: AtomicU64,
    stopping: Arc<AtomicBool>,
}

fn receive(
    stdout: ChildStdout,
    requests: Requests,
    stopping: Arc<AtomicBool>,
    on_exit: Option<ExitHook>,
) {
    let mut read = BufReader::new(stdout);
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        let length = (&mut read)
            .take(MAX_RESPONSE_LINE)
            .read_until(b'\n', &mut bytes);
        if !matches!(length, Ok(n) if n > 0) || bytes.last() != Some(&b'\n') {
            break;
        }
        let Ok(response) = serde_json::from_slice::<Response>(&bytes) else {
            break;
        };
        let mut inbox = requests.lock().expect("request lock");
        let pending = &mut inbox.pending;
        if let Some(entry) = pending.get_mut(&response.id) {
            match response.event {
                Event::Chunk => {
                    let stopped = matches!(
                        response.value.get("kind").and_then(Value::as_str),
                        Some("audio-stopped" | "watch-stopped")
                    );
                    entry.stopped |= stopped;
                    (entry.chunk)(response.value);
                    if stopped && entry.reply.is_none() {
                        pending.remove(&response.id);
                    }
                }
                Event::Result => {
                    let operation = entry.operation;
                    let track = entry.track.clone();
                    if let Some(reply) = entry.reply.take() {
                        let _ = reply.send(Ok(response.value));
                    }
                    if entry.stopped || !matches!(operation, Operation::AudioStart | Operation::WatchStart) {
                        pending.remove(&response.id);
                    }
                    if matches!(
                        operation,
                        Operation::SignOut | Operation::End | Operation::Start | Operation::Resume
                    ) {
                        pending.retain(|_, request| {
                            !matches!(
                                request.operation,
                                Operation::AudioStart | Operation::WatchStart
                            )
                        });
                    } else if matches!(operation, Operation::WatchStop) {
                        pending.retain(|_, request| {
                            !matches!(request.operation, Operation::WatchStart)
                        });
                    } else if matches!(operation, Operation::AudioStop) {
                        pending.retain(|_, request| {
                            !matches!(request.operation, Operation::AudioStart)
                                || request.track != track
                        });
                    }
                }
                Event::Error => {
                    let failure = serde_json::from_value(response.value)
                        .unwrap_or_else(|_| Failure::transport());
                    if let Some(reply) = entry.reply.take() {
                        let _ = reply.send(Err(failure));
                    }
                    pending.remove(&response.id);
                }
            }
        }
    }
    let mut inbox = requests.lock().expect("request lock");
    inbox.alive = false;
    inbox.pending.clear();
    drop(inbox);
    if !stopping.load(Ordering::Acquire) {
        if let Some(callback) = on_exit {
            callback();
        }
    }
}

impl Sidecar {
    pub fn start(directory: &Path) -> Result<Self, Failure> {
        Self::start_with_exit_hook(directory, None, None)
    }

    pub fn start_with_exit_hook(
        directory: &Path,
        audio_ipc_path: Option<&str>,
        on_exit: Option<ExitHook>,
    ) -> Result<Self, Failure> {
        let binary = if cfg!(windows) { "node.exe" } else { "node" };
        let mut command = Command::new(directory.join(binary));
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        if let Some(ipc_path) = audio_ipc_path {
            command.env("REPLIKA_AUDIO_IPC_PATH", ipc_path);
        } else {
            command.env_remove("REPLIKA_AUDIO_IPC_PATH");
        }
        let mut child = command
            .arg(directory.join("worker.cjs"))
            .current_dir(directory)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| Failure::transport())?;
        let write = child.stdin.take().expect("piped input");
        let stdout = child.stdout.take().expect("piped output");
        let requests = Arc::new(Mutex::new(Inbox {
            alive: true,
            pending: HashMap::new(),
        }));
        let queue = requests.clone();
        let stopping = Arc::new(AtomicBool::new(false));
        let stop_flag = stopping.clone();
        std::thread::spawn(move || receive(stdout, queue, stop_flag, on_exit));
        Ok(Self {
            child: Mutex::new(child),
            write: Mutex::new(BufWriter::new(write)),
            requests,
            next: AtomicU64::new(1),
            stopping,
        })
    }

    pub fn is_alive(&self) -> bool {
        self.requests.lock().expect("request lock").alive
    }

    pub fn request(
        &self,
        op: Operation,
        args: Value,
        chunk: impl Fn(Value) + Send + 'static,
    ) -> Reply {
        let id = self.next.fetch_add(1, Ordering::Relaxed).to_string();
        let (reply, response) = mpsc::sync_channel(1);
        {
            let mut inbox = self.requests.lock().expect("request lock");
            if !inbox.alive {
                return Err(Failure::transport());
            }
            let track = args.get("track").and_then(Value::as_str).map(str::to_owned);
            inbox.pending.insert(
                id.clone(),
                Pending {
                    reply: Some(reply),
                    stopped: false,
                    chunk: Box::new(chunk),
                    operation: op,
                    track,
                },
            );
        }
        let request = Request { id: &id, op, args };
        let written = {
            let mut write = self.write.lock().expect("writer lock");
            serde_json::to_writer(&mut *write, &request).is_ok()
                && write.write_all(b"\n").and_then(|_| write.flush()).is_ok()
        };
        if !written {
            self.requests
                .lock()
                .expect("request lock")
                .pending
                .remove(&id);
            return Err(Failure::transport());
        }
        response
            .recv()
            .unwrap_or_else(|_| Err(Failure::transport()))
    }

    pub fn stop(&self) {
        self.stopping.store(true, Ordering::Release);
        let mut child = self.child.lock().expect("child lock");
        if child.try_wait().ok().flatten().is_some() {
            return;
        }
        if let Ok(mut pipe) = self.write.try_lock() {
            let _ = pipe
                .write_all(b"{\"id\":\"host-shutdown\",\"op\":\"shutdown\",\"args\":{}}\n")
                .and_then(|_| pipe.flush());
        }
        for _ in 0..20 {
            if child.try_wait().ok().flatten().is_some() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        #[cfg(unix)]
        unsafe {
            // The worker owns its group; stop any capture descendants as well.
            libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL);
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_backoff_grows_exponentially_and_caps() {
        let mut backoff = RestartBackoff::new();
        assert_eq!(backoff.next_delay(), Some((1, Duration::from_millis(500))));
        assert_eq!(backoff.next_delay(), Some((2, Duration::from_millis(1000))));
        assert_eq!(backoff.next_delay(), Some((3, Duration::from_millis(2000))));
        assert_eq!(backoff.next_delay(), Some((4, Duration::from_millis(4000))));
        assert_eq!(backoff.next_delay(), Some((5, Duration::from_millis(8000))));
        assert_eq!(backoff.next_delay(), None);

        backoff.reset();
        assert_eq!(backoff.next_delay(), Some((1, Duration::from_millis(500))));
    }

    #[test]
    fn operation_deserializes_reasoning_dual_answer_and_local_context() {
        for raw in ["\"reasoning-set\"", "\"dual-answer-set\"", "\"context-local\""] {
            let op: Operation = serde_json::from_str(raw).expect("valid operation");
            assert_eq!(serde_json::to_string(&op).unwrap(), raw);
        }
    }
}
