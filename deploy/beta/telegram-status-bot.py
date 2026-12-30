#!/usr/bin/env python3
"""Interactive on-demand VPS status bot for GhostTalk (stdlib only, no pip deps).

Strictly restricted to TELEGRAM_CHAT_ID. Uses Telegram long polling (no open ports).
Commands: /start, /status, /models, /metrics, /server + inline navigation buttons.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

COMPOSE_PROJECT = os.environ.get("BETA_COMPOSE_PROJECT", "replika-beta").strip() or "replika-beta"
HOST_LABEL = (
    os.environ.get("TELEGRAM_ALERT_HOST")
    or os.environ.get("DOMAIN")
    or "ghosttalk.tech"
).strip()
TLS_CERT_PATH = os.environ.get(
    "TLS_CERT_PATH",
    "/var/lib/replika/acme/production/config/live/ghosttalk.tech/fullchain.pem",
)
TLS_IP_CERT_PATH = os.environ.get(
    "TLS_IP_CERT_PATH",
    "/var/lib/replika/acme/production/config/live/201.50.112.5/fullchain.pem",
)
BACKUP_DIR = os.environ.get("BETA_LOCAL_BACKUP_DIR", "/var/backups/replika")
SERVICES = ("proxy", "core", "node", "review-worker", "db")
RUNNING = True


def _handle_stop(_signum: int, _frame: Any) -> None:
    global RUNNING
    RUNNING = False


def is_authorized_chat(chat_id: Any, allowed_chat_id: str) -> bool:
    if not allowed_chat_id:
        return False
    return str(chat_id) == str(allowed_chat_id).strip()


def status_dot(status: str | None) -> str:
    if status in ("green", "ok", "healthy", "running", "true", "verified"):
        return "🟢"
    if status in ("yellow", "starting", "degraded"):
        return "🟡"
    if status in ("unknown", "none", "", None):
        return "⚪"
    return "🔴"


def _run_cmd(cmd: list[str], timeout: int = 6, env: dict[str, str] | None = None) -> tuple[int, str]:
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
            check=False,
        )
        return proc.returncode, proc.stdout.strip()
    except Exception:
        return 1, ""


def fetch_container_json(service: str, url: str, headers: dict[str, str] | None = None) -> dict[str, Any] | None:
    cname = f"{COMPOSE_PROJECT}-{service}-1"
    header_json = json.dumps(headers or {})
    script = (
        "const h=JSON.parse(process.env._HDR||'{}');"
        "fetch(process.env._URL,{headers:h}).then(async r=>{"
        "if(!r.ok)process.exit(1);process.stdout.write(await r.text());"
        "}).catch(()=>process.exit(1))"
    )
    cmd = [
        "docker", "exec",
        "-e", f"_URL={url}",
        "-e", "_HDR",
        cname, "node", "-e", script,
    ]
    env = {**os.environ, "_HDR": header_json}
    code, out = _run_cmd(cmd, timeout=6, env=env)
    if code != 0 or not out:
        return None
    try:
        data = json.loads(out)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def collect_docker() -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for svc in SERVICES:
        cname = f"{COMPOSE_PROJECT}-{svc}-1"
        code, out = _run_cmd(
            [
                "docker", "inspect", "-f",
                "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.StartedAt}}|{{.RestartCount}}|{{.State.OOMKilled}}",
                cname,
            ],
            timeout=5,
        )
        if code != 0 or not out:
            rows.append({
                "service": svc,
                "state": "missing",
                "health": "missing",
                "uptime": "-",
                "restarts": 0,
                "oom_killed": False,
            })
            continue
        parts = out.split("|")
        state = parts[0] if len(parts) > 0 else "unknown"
        health = parts[1] if len(parts) > 1 else "none"
        started = parts[2] if len(parts) > 2 else ""
        try:
            restarts = int(parts[3]) if len(parts) > 3 and parts[3].strip().isdigit() else 0
        except Exception:
            restarts = 0
        oom_killed = (parts[4].strip().lower() == "true") if len(parts) > 4 else False
        uptime = format_uptime(started)
        rows.append({
            "service": svc,
            "state": state,
            "health": health,
            "uptime": uptime,
            "restarts": restarts,
            "oom_killed": oom_killed,
        })
    return rows


def format_uptime(iso_ts: str) -> str:
    if not iso_ts or iso_ts.startswith("0001-"):
        return "-"
    try:
        clean = iso_ts.split(".")[0].rstrip("Z")
        started = dt.datetime.fromisoformat(clean).replace(tzinfo=dt.timezone.utc)
        delta = dt.datetime.now(dt.timezone.utc) - started
        secs = max(0, int(delta.total_seconds()))
        days, rem = divmod(secs, 86400)
        hours, rem = divmod(rem, 3600)
        mins = rem // 60
        if days > 0:
            return f"{days}д {hours}ч"
        if hours > 0:
            return f"{hours}ч {mins}м"
        return f"{mins}м"
    except Exception:
        return "-"


def collect_host_stats() -> dict[str, Any]:
    disk = shutil.disk_usage("/")
    disk_pct = round((disk.used / disk.total) * 100, 1) if disk.total else 0.0
    disk_free_gb = round(disk.free / (1024 ** 3), 1)

    mem_total_mb = 0
    mem_used_mb = 0
    swap_total_mb = 0
    swap_used_mb = 0
    try:
        meminfo: dict[str, int] = {}
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    meminfo[parts[0].rstrip(":")] = int(parts[1])
        total_kb = meminfo.get("MemTotal", 0)
        avail_kb = meminfo.get("MemAvailable", 0)
        mem_total_mb = total_kb // 1024
        mem_used_mb = max(0, (total_kb - avail_kb) // 1024)
        stotal_kb = meminfo.get("SwapTotal", 0)
        sfree_kb = meminfo.get("SwapFree", 0)
        swap_total_mb = stotal_kb // 1024
        swap_used_mb = max(0, (stotal_kb - sfree_kb) // 1024)
    except Exception:
        pass
    mem_pct = round((mem_used_mb / mem_total_mb) * 100, 1) if mem_total_mb else 0.0

    load1: float | None = None
    try:
        with open("/proc/loadavg", "r", encoding="utf-8") as f:
            raw_load = f.read().split()
            if raw_load:
                load1 = round(float(raw_load[0]), 2)
    except Exception:
        load1 = None

    tls_days: int | None = None
    if TLS_CERT_PATH and os.path.isfile(TLS_CERT_PATH):
        code, out = _run_cmd(["openssl", "x509", "-enddate", "-noout", "-in", TLS_CERT_PATH], timeout=5)
        if code == 0 and "=" in out:
            raw = out.split("=", 1)[1].strip()
            try:
                exp = dt.datetime.strptime(raw, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=dt.timezone.utc)
                tls_days = int((exp - dt.datetime.now(dt.timezone.utc)).total_seconds() // 86400)
            except Exception:
                tls_days = None

    tls_ip_hours: int | None = None
    if TLS_IP_CERT_PATH and os.path.isfile(TLS_IP_CERT_PATH):
        code, out = _run_cmd(["openssl", "x509", "-enddate", "-noout", "-in", TLS_IP_CERT_PATH], timeout=5)
        if code == 0 and "=" in out:
            raw = out.split("=", 1)[1].strip()
            try:
                exp = dt.datetime.strptime(raw, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=dt.timezone.utc)
                tls_ip_hours = int((exp - dt.datetime.now(dt.timezone.utc)).total_seconds() // 3600)
            except Exception:
                tls_ip_hours = None

    backup_age_h: float | None = None
    bdir = Path(BACKUP_DIR)
    if bdir.is_dir():
        archives = sorted(bdir.glob("ia-backup-*.tar.gz"), key=lambda p: p.stat().st_mtime, reverse=True)
        if archives:
            age_sec = max(0.0, time.time() - archives[0].stat().st_mtime)
            backup_age_h = round(age_sec / 3600.0, 1)

    return {
        "disk_pct": disk_pct,
        "disk_free_gb": disk_free_gb,
        "mem_used_mb": mem_used_mb,
        "mem_total_mb": mem_total_mb,
        "mem_pct": mem_pct,
        "swap_used_mb": swap_used_mb,
        "swap_total_mb": swap_total_mb,
        "load1": load1,
        "tls_days": tls_days,
        "tls_ip_hours": tls_ip_hours,
        "backup_age_h": backup_age_h,
    }


def collect_snapshot(node_secret: str = "") -> dict[str, Any]:
    core_health = fetch_container_json("core", "http://127.0.0.1:8090/healthz")
    node_health = fetch_container_json("node", "http://127.0.0.1:8080/healthz")
    public_status = fetch_container_json("core", "http://127.0.0.1:8090/api/public/status")
    node_metrics = fetch_container_json("node", "http://127.0.0.1:8080/metrics")
    core_metrics = (
        fetch_container_json("core", "http://127.0.0.1:8090/internal/metrics", {"x-node-secret": node_secret})
        if node_secret
        else None
    )
    return {
        "ts": dt.datetime.now(dt.timezone.utc).strftime("%H:%M:%S UTC"),
        "docker": collect_docker(),
        "host": collect_host_stats(),
        "core_health": core_health,
        "node_health": node_health,
        "public_status": public_status,
        "node_metrics": node_metrics,
        "core_metrics": core_metrics,
    }


def _format_transport_line(provider_transport: Any) -> str:
    if not isinstance(provider_transport, list) or not provider_transport:
        return ""
    parts: list[str] = []
    for item in provider_transport:
        if not isinstance(item, dict):
            continue
        prov = str(item.get("provider") or "provider")
        ok = bool(item.get("ok"))
        rtt = item.get("rttMs")
        stale = bool(item.get("stale"))
        if ok and isinstance(rtt, (int, float)):
            parts.append(f"🟢 {prov} ({int(round(rtt))} мс)")
        elif stale:
            parts.append(f"🔴 {prov} (устарело)")
        else:
            parts.append(f"🔴 {prov} (сбой)")
    return " · ".join(parts)


def format_summary(snap: dict[str, Any]) -> str:
    docker = snap.get("docker") or []
    running = sum(1 for c in docker if c.get("state") == "running" and c.get("health") in ("healthy", "none"))
    total = len(docker) or len(SERVICES)
    docker_ok = running == total
    oom_any = any(bool(c.get("oom_killed")) for c in docker)
    restarted = [
        f"{c.get('service')}: {c.get('restarts', 0)}" + (" (OOM)" if c.get("oom_killed") else "")
        for c in docker
        if (isinstance(c.get("restarts"), int) and c.get("restarts", 0) > 0) or c.get("oom_killed")
    ]

    ch = snap.get("core_health") or {}
    rw = ch.get("reviewWorker") or {}
    rw_ok = bool(rw.get("online") and rw.get("compatible"))
    rw_model_status = rw.get("modelStatus")
    rw_model_bad = rw_model_status == "unavailable"
    rw_err = rw.get("lastError")
    if not rw_ok:
        rw_label = "🔴 оффлайн / ошибка"
    elif rw_model_bad:
        rw_label = f"🔴 модель недоступна ({rw_err})" if rw_err else "🔴 модель недоступна"
    elif rw_model_status == "verified":
        rw_label = "🟢 онлайн (модель OK)"
    else:
        rw_label = "🟢 онлайн"

    ps = snap.get("public_status") or {}
    servers = ps.get("servers") or {}
    speech = servers.get("speech") or {}
    llm = servers.get("llm") or {}

    host = snap.get("host") or {}
    nm = snap.get("node_metrics") or {}
    cm = snap.get("core_metrics") or {}
    provider_transport = cm.get("providerTransport") or []
    transport_bad = any(isinstance(t, dict) and not t.get("ok") for t in provider_transport)
    transport_line = _format_transport_line(provider_transport)

    all_good = (
        docker_ok
        and not oom_any
        and bool(ch.get("ok"))
        and bool((snap.get("node_health") or {}).get("ok"))
        and rw_ok
        and not rw_model_bad
        and not transport_bad
        and speech.get("status") != "red"
        and llm.get("status") != "red"
    )
    header = f"{'🟢' if all_good else '🔴'} GhostTalk VPS ({HOST_LABEL})"

    lines = [
        header,
        f"Обновлено: {snap.get('ts', '-')}",
        "",
        f"🐳 Контейнеры: {'🟢' if docker_ok and not oom_any else '🔴'} {running}/{total} работают",
        f"🔍 Review Worker: {rw_label}",
        f"🎙 STT (Речь): {status_dot(speech.get('status'))} {speech.get('statusLabel') or speech.get('status') or 'нет данных'}",
        f"🤖 LLM (Ответы): {status_dot(llm.get('status'))} {llm.get('statusLabel') or llm.get('status') or 'нет данных'}",
    ]
    if transport_line:
        lines.append(f"🔌 Провайдеры: {transport_line}")
    if restarted:
        lines.append(f"⚠️ Рестарты/OOM: {', '.join(restarted)}")
    lines.extend([
        "",
        f"📊 Активных встреч: {nm.get('meetings', 0)} · Аудио-линий: {nm.get('lanes', 0)}",
        f"⚡ Ошибок провайдеров: {nm.get('providerErrors', 0)} · Circuit Breaker: {nm.get('circuitBreakerTrips', 0)}",
        f"💾 Диск: {host.get('disk_pct', 0)}% (свободно {host.get('disk_free_gb', 0)} ГБ) · RAM: {host.get('mem_used_mb', 0)}/{host.get('mem_total_mb', 0)} МБ",
    ])
    tls_days = host.get("tls_days")
    tls_ip_hours = host.get("tls_ip_hours")
    if tls_days is not None and tls_ip_hours is not None:
        lines.append(f"🔒 TLS сертификат: домен {tls_days} дн. · IP {tls_ip_hours} ч.")
    elif tls_days is not None:
        lines.append(f"🔒 TLS сертификат: осталось {tls_days} дн.")
    elif tls_ip_hours is not None:
        lines.append(f"🔒 TLS IP: осталось {tls_ip_hours} ч.")
    if host.get("backup_age_h") is not None:
        lines.append(f"📦 Последний бэкап: {host['backup_age_h']} ч. назад")
    return "\n".join(lines)


def format_models(snap: dict[str, Any]) -> str:
    ps = snap.get("public_status")
    if not ps:
        return f"🔴 Модели и AI ({HOST_LABEL})\nНе удалось получить /api/public/status от core."
    servers = ps.get("servers") or {}
    speech = servers.get("speech") or {}
    llm = servers.get("llm") or {}
    cm = snap.get("core_metrics") or {}
    transport_line = _format_transport_line(cm.get("providerTransport") or [])
    lines = [
        f"🤖 Модели и AI ({HOST_LABEL}) · {snap.get('ts', '-')}",
        f"Речь: {status_dot(speech.get('status'))} {speech.get('statusLabel') or speech.get('status')}",
        f"LLM: {status_dot(llm.get('status'))} {llm.get('statusLabel') or llm.get('status')}",
    ]
    if transport_line:
        lines.append(f"Транспорт: {transport_line}")
    lines.append("")
    models = ps.get("models") or []
    if not models:
        lines.append("Включённые модели не найдены.")
    for m in models:
        dot = status_dot(m.get("status"))
        name = m.get("name") or "model"
        kind = m.get("kind") or ""
        lat = m.get("latencyMs")
        lat_txt = f"{lat} мс" if isinstance(lat, (int, float)) else "—"
        lines.append(f"{dot} {name} [{kind}] · {lat_txt}")
    return "\n".join(lines)


def format_metrics(snap: dict[str, Any]) -> str:
    nm = snap.get("node_metrics") or {}
    cm = snap.get("core_metrics") or {}
    ch = snap.get("core_health") or {}
    rw = ch.get("reviewWorker") or {}
    lines = [f"📊 Метрики ({HOST_LABEL}) · {snap.get('ts', '-')}", ""]
    if nm:
        lines.extend([
            "Meeting Node:",
            f"• Встреч: {nm.get('meetings', 0)} · Линий: {nm.get('lanes', 0)} · Outbox: {nm.get('outbox', 0)}",
            f"• Ответов всего: {nm.get('answersTotal', 0)} · Ошибок: {nm.get('answersFailed', 0)} · Fallback: {nm.get('answerFallbacks', 0)}",
            f"• Ошибки провайдеров: {nm.get('providerErrors', 0)} · Реконнекты STT: {nm.get('laneReconnects', 0)}",
            f"• Circuit Breaker trips: {nm.get('circuitBreakerTrips', 0)}",
        ])
        sc = nm.get("speechConnections")
        if isinstance(sc, dict):
            audio_kb = round(float(sc.get("audioBytesSent", 0)) / 1024.0, 1)
            lines.append(
                f"• STT ({sc.get('provider', 'speech')}): active={sc.get('active', 0)} · opened={sc.get('opened', 0)} · failed={sc.get('failed', 0)} · audio={audio_kb} КБ"
            )
        nk = nm.get("nexaraKeys")
        if isinstance(nk, dict):
            lines.append(
                f"• Nexara ключи: {nk.get('activatedKeys', 0)} акт. ({nk.get('activatedRemainingMinutes', 0)} мин), "
                f"{nk.get('reserveKeys', 0)} резерв, {nk.get('deadKeys', 0)} исчерп., "
                f"всего {nk.get('totalRemainingMinutes', 0)} мин"
            )
        or_bal = nm.get("openrouter")
        if isinstance(or_bal, dict):
            or_parts: list[str] = []
            if isinstance(or_bal.get("usage"), (int, float)):
                or_parts.append(f"расход ${float(or_bal['usage']):.4f}")
            rem = or_bal.get("limitRemaining")
            if not isinstance(rem, (int, float)):
                rem = or_bal.get("creditsRemaining")
            if isinstance(rem, (int, float)):
                or_parts.append(f"остаток ${float(rem):.4f}")
            if or_bal.get("error"):
                or_parts.append(f"ошибка: {or_bal['error']}")
            if or_parts:
                lines.append(f"• OpenRouter: {' · '.join(or_parts)}")
        dropped = nm.get("audioBytesDropped")
        overhead = nm.get("overheadMs")
        if dropped is not None or isinstance(overhead, dict):
            extra = f"• Аудио дропы: {dropped if dropped is not None else 0} Б"
            if isinstance(overhead, dict):
                extra += f" · overhead p50={overhead.get('p50', 0)}/p95={overhead.get('p95', 0)} мс"
            lines.append(extra)
        lines.extend([
            f"• Память Node: RSS {round(float(nm.get('rssMb', 0)), 1)} МБ · Heap {round(float(nm.get('heapUsedMb', 0)), 1)} МБ",
            f"• Event Loop p99: {round(float(nm.get('eventLoopDelayP99Ms', 0)), 1)} мс",
        ])
    else:
        lines.append("Meeting Node: 🔴 /metrics недоступен")

    lines.append("")
    if cm:
        http = cm.get("http") or {}
        db = cm.get("dbPool") or {}
        lines.extend([
            "Core API:",
            f"• HTTP: 2xx={http.get('status2xx', 0)} · 4xx={http.get('status4xx', 0)} · 429={http.get('status429', 0)} · 5xx={http.get('status5xx', 0)}",
            f"• DB Pool: total={db.get('total', 0)} · idle={db.get('idle', 0)} · waiting={db.get('waiting', 0)}",
            f"• Память Core: RSS {round(float(cm.get('rssMb', 0)), 1)} МБ · Heap {round(float(cm.get('heapUsedMb', 0)), 1)} МБ",
        ])
        if rw.get("modelStatus"):
            err_suffix = f" ({rw['lastError']})" if rw.get("lastError") else ""
            lines.append(f"• Review model: {rw['modelStatus']}{err_suffix}")
        cm_models = cm.get("models")
        if isinstance(cm_models, list) and cm_models:
            total_req = sum(int(m.get("requests", 0)) for m in cm_models if isinstance(m, dict))
            total_cost = sum(float(m.get("totalCostUsd", 0.0)) for m in cm_models if isinstance(m, dict))
            top = cm_models[0] if isinstance(cm_models[0], dict) else {}
            top_name = top.get("model") or "—"
            lines.append(f"• LLM модели: {total_req} запр. · ${total_cost:.4f} · топ: {top_name}")
    else:
        lines.append("Core API: /internal/metrics недоступен")
    return "\n".join(lines)


def _fmt_tokens(n: Any) -> str:
    val = int(n) if isinstance(n, (int, float)) else 0
    if val >= 1_000_000:
        return f"{val / 1_000_000:.1f}M"
    if val >= 1_000:
        return f"{val / 1_000:.1f}k"
    return str(val)


def _fmt_usd(val: Any) -> str:
    if not isinstance(val, (int, float)):
        return "—"
    v = float(val)
    if v >= 1.0:
        return f"${v:.2f}"
    return f"${v:.4f}"


def format_analytics(snap: dict[str, Any]) -> str:
    nm = snap.get("node_metrics") or {}
    cm = snap.get("core_metrics") or {}
    lines = [f"📈 Аналитика ({HOST_LABEL}) · {snap.get('ts', '-')}", ""]

    # 1. Nexara keys detailed report
    nk = nm.get("nexaraKeys")
    lines.append("🎙 Nexara ключи:")
    if isinstance(nk, dict):
        total_min = float(nk.get("totalRemainingMinutes", 0) or 0)
        act_min = float(nk.get("activatedRemainingMinutes", 0) or 0)
        est_rub = total_min * 0.6  # 0.01 RUB/s = 0.6 RUB/min
        lines.append(
            f"• Всего: {nk.get('totalKeys', 0)} · акт. {nk.get('activatedKeys', 0)} ({act_min:.1f} мин) · "
            f"резерв {nk.get('reserveKeys', 0)} · списано {nk.get('deadKeys', 0)}"
        )
        lines.append(f"• Остаток пула: {total_min:.1f} мин (~{est_rub:.1f} ₽)")
        keys = nk.get("keys")
        if isinstance(keys, list) and keys:
            def _key_sort(k: Any) -> tuple[int, float]:
                if not isinstance(k, dict):
                    return (9, 0.0)
                st = k.get("status")
                act = bool(k.get("activated"))
                if st == "healthy" and act:
                    return (0, -float(k.get("remainingMinutes", 0) or 0))
                if st == "cooldown":
                    return (1, -float(k.get("remainingMinutes", 0) or 0))
                if st != "dead" and not act:
                    return (2, -float(k.get("remainingMinutes", 0) or 0))
                return (3, -float(k.get("usedMinutes", 0) or 0))

            sorted_keys = sorted([k for k in keys if isinstance(k, dict)], key=_key_sort)
            for k in sorted_keys[:15]:
                st = str(k.get("status") or "unknown")
                act = bool(k.get("activated"))
                dot = "🔴" if st == "dead" else ("🟡" if st == "cooldown" else ("🟢" if act else "⚪"))
                role = "списан" if st == "dead" else ("cooldown" if st == "cooldown" else ("акт." if act else "резерв"))
                rem_m = float(k.get("remainingMinutes", 0) or 0)
                used_m = float(k.get("usedMinutes", 0) or 0)
                rem_rub = rem_m * 0.6
                streams = int(k.get("activeStreams", 0) or 0)
                streams_txt = f" · стримы:{streams}" if streams > 0 else ""
                lines.append(
                    f"  {dot} {k.get('keyId', '?')} [{role}] · ост. {rem_m:.1f}м (~{rem_rub:.1f}₽) · исп. {used_m:.1f}м{streams_txt}"
                )
            if len(sorted_keys) > 15:
                lines.append(f"  … и ещё {len(sorted_keys) - 15} ключей")
    else:
        lines.append("• Нет данных по пулу Nexara")

    # 2. OpenRouter balance & usage
    lines.append("")
    lines.append("💳 OpenRouter:")
    or_bal = nm.get("openrouter")
    if isinstance(or_bal, dict):
        if or_bal.get("error") and or_bal.get("usage") is None:
            lines.append(f"• 🔴 Ошибка получения баланса ({or_bal['error']})")
        else:
            usage_parts = [f"всего {_fmt_usd(or_bal.get('usage'))}"]
            if isinstance(or_bal.get("usageDaily"), (int, float)):
                usage_parts.append(f"24ч {_fmt_usd(or_bal.get('usageDaily'))}")
            if isinstance(or_bal.get("usageMonthly"), (int, float)):
                usage_parts.append(f"мес {_fmt_usd(or_bal.get('usageMonthly'))}")
            lines.append(f"• Расход: {' · '.join(usage_parts)}")
            limit_val = or_bal.get("limit")
            rem_val = or_bal.get("limitRemaining")
            if isinstance(or_bal.get("creditsRemaining"), (int, float)):
                lines.append(
                    f"• Кредиты: остаток {_fmt_usd(or_bal.get('creditsRemaining'))} "
                    f"(из {_fmt_usd(or_bal.get('totalCredits'))})"
                )
            elif isinstance(limit_val, (int, float)) or isinstance(rem_val, (int, float)):
                lines.append(f"• Лимит: {_fmt_usd(limit_val)} · Остаток: {_fmt_usd(rem_val)}")
            elif limit_val is None and "limit" in or_bal:
                lines.append("• Лимит ключа: без лимита")
            if or_bal.get("error"):
                lines.append(f"• ⚠️ Последнее обновление: {or_bal['error']}")
    else:
        lines.append("• OpenRouter не настроен или /metrics недоступен")

    # 3. Models usage statistics
    lines.append("")
    lines.append("🤖 Статистика моделей:")
    cm_models = cm.get("models")
    if isinstance(cm_models, list) and cm_models:
        for m in cm_models[:10]:
            if not isinstance(m, dict):
                continue
            name = str(m.get("model") or "unknown")
            req = int(m.get("requests", 0) or 0)
            req24 = int(m.get("requests24h", 0) or 0)
            in_t = _fmt_tokens(m.get("inputTokens", 0))
            out_t = _fmt_tokens(m.get("outputTokens", 0))
            cost = _fmt_usd(m.get("totalCostUsd", 0.0))
            cost24 = _fmt_usd(m.get("totalCostUsd24h", 0.0))
            lines.append(f"• {name}: {req} запр. (24ч: {req24}) · {in_t}/{out_t} ток · {cost} (24ч: {cost24})")
    else:
        lines.append("• Нет данных по запросам моделей")

    return "\n".join(lines)


def format_server(snap: dict[str, Any]) -> str:
    docker = snap.get("docker") or []
    host = snap.get("host") or {}
    lines = [f"🐳 Сервер и Docker ({HOST_LABEL}) · {snap.get('ts', '-')}", ""]
    for c in docker:
        st = c.get("state", "missing")
        hl = c.get("health", "none")
        restarts = int(c.get("restarts", 0)) if isinstance(c.get("restarts"), int) else 0
        oom_killed = bool(c.get("oom_killed"))
        ok = st == "running" and hl in ("healthy", "none") and not oom_killed
        dot = "🟢" if ok else ("🟡" if hl == "starting" else "🔴")
        health_str = f" ({hl})" if hl != "none" else ""
        restart_str = f" · рестартов: {restarts}" if restarts > 0 else ""
        oom_str = " · OOM!" if oom_killed else ""
        lines.append(f"{dot} {c['service']}: {st}{health_str} · up {c.get('uptime', '-')}{restart_str}{oom_str}")
    lines.extend([
        "",
        f"💾 Диск /: {host.get('disk_pct', 0)}% (свободно {host.get('disk_free_gb', 0)} ГБ)",
        f"🧠 RAM: {host.get('mem_used_mb', 0)} / {host.get('mem_total_mb', 0)} МБ",
    ])
    if host.get("swap_total_mb"):
        lines.append(f"Swap: {host.get('swap_used_mb', 0)}/{host.get('swap_total_mb', 0)} МБ")
    if host.get("load1") is not None:
        lines.append(f"📈 Load: {host['load1']}")
    lines.append(f"🔒 TLS: {host['tls_days']} дн." if host.get("tls_days") is not None else "🔒 TLS: нет данных")
    if host.get("tls_ip_hours") is not None:
        lines.append(f"🔒 TLS IP: {host['tls_ip_hours']} ч.")
    lines.append(f"📦 Бэкап: {host['backup_age_h']} ч. назад" if host.get("backup_age_h") is not None else "📦 Бэкап: не найден")
    return "\n".join(lines)


def build_keyboard(view: str) -> dict[str, Any]:
    return {
        "inline_keyboard": [
            [
                {"text": "🔄 Обновить", "callback_data": f"view:{view}"},
                {"text": "📋 Общее", "callback_data": "view:status"},
                {"text": "📈 Аналитика", "callback_data": "view:analytics"},
            ],
            [
                {"text": "🤖 Модели и AI", "callback_data": "view:models"},
                {"text": "🐳 Сервер", "callback_data": "view:server"},
                {"text": "📊 Метрики", "callback_data": "view:metrics"},
            ],
        ]
    }


def truncate_telegram_text(text: str, limit: int = 4096) -> str:
    if len(text) <= limit:
        return text
    return text[: max(1, limit - 1)] + "…"


def render_view(view: str, node_secret: str) -> tuple[str, dict[str, Any]]:
    snap = collect_snapshot(node_secret)
    if view == "models":
        return truncate_telegram_text(format_models(snap)), build_keyboard("models")
    if view == "metrics":
        return truncate_telegram_text(format_metrics(snap)), build_keyboard("metrics")
    if view == "analytics":
        return truncate_telegram_text(format_analytics(snap)), build_keyboard("analytics")
    if view == "server":
        return truncate_telegram_text(format_server(snap)), build_keyboard("server")
    return truncate_telegram_text(format_summary(snap)), build_keyboard("status")


def tg_call(token: str, method: str, payload: dict[str, Any], timeout: int = 35) -> dict[str, Any] | None:
    url = f"https://api.telegram.org/bot{token}/{method}"
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            return body if isinstance(body, dict) else None
    except urllib.error.HTTPError as err:
        # Ignore "message is not modified" (400) when user taps Refresh with identical text
        if err.code == 400:
            return None
        return None
    except Exception:
        return None


def main() -> int:
    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)

    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    allowed_chat = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    node_secret = os.environ.get("NODE_SECRET", "").strip()

    if not token or not allowed_chat:
        sys.stderr.write("telegram-status-bot: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing\n")
        return 1

    tg_call(
        token,
        "setMyCommands",
        {
            "commands": [
                {"command": "status", "description": "Общее состояние VPS и сервисов"},
                {"command": "analytics", "description": "Аналитика: ключи Nexara, OpenRouter, модели"},
                {"command": "keys", "description": "Ключи Nexara и баланс OpenRouter"},
                {"command": "models", "description": "Статус AI и STT моделей (Nexara / LLM)"},
                {"command": "server", "description": "Docker-контейнеры, диск, RAM, TLS, бэкап"},
                {"command": "metrics", "description": "Живые метрики node и core"},
            ]
        },
        timeout=10,
    )

    offset = 0
    while RUNNING:
        res = tg_call(
            token,
            "getUpdates",
            {"offset": offset, "timeout": 25, "allowed_updates": ["message", "callback_query"]},
            timeout=35,
        )
        if not res or not res.get("ok"):
            time.sleep(3)
            continue

        for upd in res.get("result") or []:
            upd_id = upd.get("update_id")
            if isinstance(upd_id, int) and upd_id >= offset:
                offset = upd_id + 1

            msg = upd.get("message")
            if isinstance(msg, dict):
                chat = msg.get("chat") or {}
                chat_id = chat.get("id")
                if not is_authorized_chat(chat_id, allowed_chat):
                    continue
                text = str(msg.get("text") or "").strip().lower()
                cmd = text.split()[0].split("@")[0] if text else ""
                view_map = {
                    "/start": "status",
                    "/status": "status",
                    "/analytics": "analytics",
                    "/keys": "analytics",
                    "/models": "models",
                    "/metrics": "metrics",
                    "/server": "server",
                }
                view = view_map.get(cmd, "status")
                reply_text, kb = render_view(view, node_secret)
                tg_call(
                    token,
                    "sendMessage",
                    {
                        "chat_id": allowed_chat,
                        "text": truncate_telegram_text(reply_text),
                        "reply_markup": kb,
                        "disable_web_page_preview": True,
                    },
                    timeout=15,
                )

            cb = upd.get("callback_query")
            if isinstance(cb, dict):
                cb_id = cb.get("id")
                cb_msg = cb.get("message") or {}
                chat_id = (cb_msg.get("chat") or {}).get("id")
                if not is_authorized_chat(chat_id, allowed_chat):
                    continue
                data = str(cb.get("data") or "")
                view = data.split(":", 1)[1] if data.startswith("view:") else "status"
                reply_text, kb = render_view(view, node_secret)
                tg_call(token, "answerCallbackQuery", {"callback_query_id": cb_id}, timeout=10)
                message_id = cb_msg.get("message_id")
                if message_id:
                    tg_call(
                        token,
                        "editMessageText",
                        {
                            "chat_id": allowed_chat,
                            "message_id": message_id,
                            "text": truncate_telegram_text(reply_text),
                            "reply_markup": kb,
                            "disable_web_page_preview": True,
                        },
                        timeout=15,
                    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
