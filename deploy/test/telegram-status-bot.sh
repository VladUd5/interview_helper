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

# 4. Unknown status renders neutral dot (never false red) + transport, IP TLS, speechConnections, reviewWorker modelStatus
assert mod.status_dot("unknown") == "⚪"
assert mod.status_dot("verified") == "🟢"
assert mod.status_dot("red") == "🔴"

snap_ext = {
    **snap,
    "docker": [
        *snap["docker"][:-1],
        {"service": "db", "state": "running", "health": "healthy", "uptime": "2д 1ч", "restarts": 2, "oom_killed": False},
    ],
    "host": {**snap["host"], "tls_ip_hours": 115, "swap_used_mb": 12, "swap_total_mb": 1024, "load1": 0.42},
    "public_status": {
        "servers": {
            "speech": {"status": "unknown", "statusLabel": "Недостаточно данных"},
            "llm": {"status": "unknown", "statusLabel": "Недостаточно данных"},
        },
        "models": [
            {"name": "Nexara Realtime", "kind": "speech", "status": "unknown", "latencyMs": None},
        ],
    },
    "node_metrics": {
        **snap["node_metrics"],
        "audioBytesDropped": 0,
        "speechConnections": {"provider": "nexara", "active": 1, "opened": 3, "closed": 2, "failed": 0, "audioBytesSent": 2048},
    },
    "core_metrics": {
        **snap["core_metrics"],
        "providerTransport": [
            {"provider": "openrouter", "rttMs": 32, "stale": False, "ok": True},
            {"provider": "nexara", "rttMs": 44, "stale": False, "ok": True},
        ],
    },
}
sum_ext = mod.format_summary(snap_ext)
assert "🟢 GhostTalk VPS" in sum_ext
assert "⚪ Недостаточно данных" in sum_ext
assert "🔴 Недостаточно данных" not in sum_ext
assert "🔌 Провайдеры: 🟢 openrouter (32 мс) · 🟢 nexara (44 мс)" in sum_ext
assert "домен 62 дн. · IP 115 ч." in sum_ext
assert "Рестарты/OOM: db: 2" in sum_ext

mod_ext = mod.format_models(snap_ext)
assert "Транспорт: 🟢 openrouter (32 мс) · 🟢 nexara (44 мс)" in mod_ext
assert "⚪ Nexara Realtime [speech] · —" in mod_ext

met_ext = mod.format_metrics(snap_ext)
assert "STT (nexara): active=1 · opened=3 · failed=0 · audio=2.0 КБ" in met_ext

srv_ext = mod.format_server(snap_ext)
assert "рестартов: 2" in srv_ext
assert "TLS IP: 115 ч." in srv_ext
assert "Load: 0.42" in srv_ext
assert "Swap: 12/1024 МБ" in srv_ext

snap_bad_rw = {
    **snap_ext,
    "core_health": {"ok": True, "reviewWorker": {"online": True, "compatible": True, "modelStatus": "unavailable", "lastError": "auth_error"}},
}
sum_bad_rw = mod.format_summary(snap_bad_rw)
assert "🔴 GhostTalk VPS" in sum_bad_rw
assert "🔴 модель недоступна (auth_error)" in sum_bad_rw

# 5. Analytics view: Nexara keys breakdown, OpenRouter balance, and per-model usage
snap_analytics = {
    **snap_ext,
    "node_metrics": {
        **snap_ext["node_metrics"],
        "nexaraKeys": {
            "totalKeys": 3,
            "activatedKeys": 2,
            "healthyKeys": 2,
            "deadKeys": 1,
            "reserveKeys": 1,
            "totalRemainingMinutes": 195.0,
            "activatedRemainingMinutes": 75.0,
            "keys": [
                {"keyId": "key_aaaaaa", "status": "healthy", "activated": True, "activeStreams": 2, "remainingMinutes": 75.0, "usedMinutes": 45.0},
                {"keyId": "key_bbbbbb", "status": "healthy", "activated": False, "activeStreams": 0, "remainingMinutes": 120.0, "usedMinutes": 0.0},
                {"keyId": "key_cccccc", "status": "dead", "activated": True, "activeStreams": 0, "remainingMinutes": 1.2, "usedMinutes": 118.8},
            ],
        },
        "openrouter": {
            "configured": True,
            "usage": 12.3456,
            "usageDaily": 1.25,
            "usageMonthly": 8.5,
            "limit": 50.0,
            "limitRemaining": 37.6544,
        },
    },
    "core_metrics": {
        **snap_ext["core_metrics"],
        "models": [
            {
                "model": "claude-sonnet",
                "requests": 42,
                "requests24h": 15,
                "inputTokens": 120000,
                "outputTokens": 18500,
                "inputTokens24h": 40000,
                "outputTokens24h": 6200,
                "totalCostUsd": 0.8421,
                "totalCostUsd24h": 0.2512,
            },
        ],
    },
}

met_an = mod.format_metrics(snap_analytics)
assert "OpenRouter: расход $12.3456 · остаток $37.6544" in met_an
assert "LLM модели: 42 запр. · $0.8421 · топ: claude-sonnet" in met_an

an_txt = mod.format_analytics(snap_analytics)
assert "📈 Аналитика" in an_txt
assert "key_aaaaaa [акт.]" in an_txt
assert "key_bbbbbb [резерв]" in an_txt
assert "key_cccccc [списан]" in an_txt
assert "Расход: всего $12.35 · 24ч $1.25 · мес $8.50" in an_txt
assert "Лимит: $50.00 · Остаток: $37.65" in an_txt
assert "claude-sonnet: 42 запр. (24ч: 15) · 120.0k/18.5k ток · $0.8421 (24ч: $0.2512)" in an_txt

kb = mod.build_keyboard("analytics")
assert any(btn.get("callback_data") == "view:analytics" for row in kb["inline_keyboard"] for btn in row)

# 6. Telegram 4096-character limit truncation safety
long_text = "x" * 5000
truncated = mod.truncate_telegram_text(long_text)
assert len(truncated) == 4096
assert truncated.endswith("…")
assert mod.truncate_telegram_text("short") == "short"

print("Telegram status bot offline test passed")
PY
