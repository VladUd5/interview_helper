#!/usr/bin/env bash
# Offline unit tests for deploy/beta/telegram-status-bot.py (no network, no Docker).
set -euo pipefail
cd "$(dirname "$0")/../.."

python3 - <<'PY'
import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location("tg_bot", Path("deploy/beta/telegram-status-bot.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. Strict chat_id authorization
assert mod.is_authorized_chat(12345, "12345") is True
assert mod.is_authorized_chat("12345", "12345") is True
assert mod.is_authorized_chat(99999, "12345") is False
assert mod.is_authorized_chat(12345, "") is False

# 2. Formatting checks (summary, models, metrics, server)
snap = {
    "ts": "12:00:00 UTC",
    "docker": [
        {"service": "proxy", "state": "running", "health": "healthy", "uptime": "1д 2ч"},
        {"service": "core", "state": "running", "health": "healthy", "uptime": "5ч 10м"},
        {"service": "node", "state": "running", "health": "healthy", "uptime": "5ч 10м"},
        {"service": "review-worker", "state": "running", "health": "none", "uptime": "1ч 5м"},
        {"service": "db", "state": "running", "health": "healthy", "uptime": "2д 1ч"},
    ],
    "host": {"disk_pct": 42.5, "disk_free_gb": 18.4, "mem_used_mb": 1400, "mem_total_mb": 4096, "tls_days": 62, "backup_age_h": 4.2},
    "core_health": {"ok": True, "reviewWorker": {"online": True, "compatible": True}},
    "node_health": {"ok": True, "core": "ok"},
    "public_status": {
        "servers": {
            "speech": {"status": "green", "statusLabel": "Работает"},
            "llm": {"status": "green", "statusLabel": "Работает"},
        },
        "models": [
            {"name": "Nexara Realtime", "kind": "speech", "status": "green", "latencyMs": 140},
            {"name": "Claude Sonnet", "kind": "text", "status": "yellow", "latencyMs": 5200},
        ],
    },
    "node_metrics": {
        "meetings": 2, "lanes": 4, "outbox": 0, "answersTotal": 18, "answersFailed": 1,
        "answerFallbacks": 2, "providerErrors": 1, "laneReconnects": 0, "circuitBreakerTrips": 1,
        "rssMb": 120.4, "heapUsedMb": 48.2, "eventLoopDelayP99Ms": 11.3,
    },
    "core_metrics": {
        "http": {"status2xx": 300, "status4xx": 4, "status429": 1, "status5xx": 0},
        "dbPool": {"total": 4, "idle": 3, "waiting": 0},
        "activeSessionCacheSize": 2,
        "rssMb": 95.1,
        "heapUsedMb": 38.7,
        "reviewWorkerOnline": True,
    },
}

summary = mod.format_summary(snap)
assert "🟢 GhostTalk VPS" in summary
assert "5/5 работают" in summary
assert "Review Worker: 🟢 онлайн" in summary
assert "Circuit Breaker: 1" in summary

models_txt = mod.format_models(snap)
assert "Nexara Realtime [speech] · 140 мс" in models_txt
assert "🟡 Claude Sonnet [text] · 5200 мс" in models_txt

metrics_txt = mod.format_metrics(snap)
assert "Circuit Breaker trips: 1" in metrics_txt
assert "2xx=300 · 4xx=4 · 429=1 · 5xx=0" in metrics_txt
assert "total=4 · idle=3 · waiting=0" in metrics_txt
assert "RSS 95.1 МБ · Heap 38.7 МБ" in metrics_txt

# 3. Verify NODE_SECRET is never passed in docker exec argv
captured = {}
orig_run_cmd = mod._run_cmd
def fake_run_cmd(cmd, timeout=6, env=None):
    captured["cmd"] = cmd
    captured["env"] = env
    return 0, '{"ok": true}'

mod._run_cmd = fake_run_cmd
try:
    res = mod.fetch_container_json(
        "core",
        "http://127.0.0.1:8090/internal/metrics",
        {"x-node-secret": "SENTINEL_NODE_SECRET_42"},
    )
    assert res == {"ok": True}
    assert all("SENTINEL_NODE_SECRET_42" not in arg for arg in captured["cmd"]), f"secret leaked in argv: {captured['cmd']}"
    assert "_HDR" in captured["cmd"]
    assert "SENTINEL_NODE_SECRET_42" in (captured["env"] or {}).get("_HDR", "")
finally:
    mod._run_cmd = orig_run_cmd

server_txt = mod.format_server(snap)
assert "🟢 review-worker: running" in server_txt
assert "TLS: 62 дн." in server_txt

print("Telegram status bot offline test passed")
PY
