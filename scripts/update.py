"""Daily data update, trend-filter signals (200 SMA and 60 EMA) and alerts.

Replicates the TradingView script "200-Day Simple Moving Average (Signals)", applied to each filter line:
  BUY  = close >= line and close[1] >= line[1] and close >= close[1]
  SELL = close <  line and close[1] <  line[1] and close <  close[1]
  A signal fires on the first BUY after a SELL (or the first ever), and vice versa.
The 60 EMA filter uses the same rule with a 60-day exponential moving average as the line.

Secrets are read from environment variables only and are never printed.
"""
from __future__ import annotations

import base64
import hashlib
import json
import math
import os
import re
import shutil
import smtplib
import ssl
import sys
import time
from datetime import date, datetime, time as dtime, timedelta, timezone
from email.message import EmailMessage
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "config" / "symbols.json"
STATE = ROOT / "state" / "state.json"
WEB = ROOT / "web"
SITE = ROOT / "_site"

SMA_LEN = 200
EMA_LEN = 60
# Trend filters. Each one has its own line and signal columns in the per-symbol rows:
# rows = [date, open, high, low, close, sma200, sma200_signal, ema60, ema60_signal]
FILTERS = {
    "sma200": {"label": "200 SMA", "line": 5, "sig": 6},
    "ema60": {"label": "60 EMA", "line": 7, "sig": 8},
}
SESSIONS = {
    # timezone, official close, time after which the daily bar is treated as final
    "us": ("America/New_York", dtime(16, 0), dtime(16, 10)),
    "eu": ("Europe/Paris", dtime(17, 35), dtime(17, 50)),
    "24h": ("UTC", dtime(0, 0), dtime(0, 0)),
    # MSCI publishes its daily close after the US close; final value from about 18:00 New York
    "msci": ("America/New_York", dtime(16, 0), dtime(18, 0)),
}


REPORT: list[str] = []
LAST = {"push": "", "email": ""}       # last log line per channel, for the health report
HISTORY: list[dict] = []               # alerts sent during this run
HEALTH: dict = {}                      # latest status per channel
MISSED: list[dict] = []                # alerts of this run that no phone received by push
PUSH_DEV: dict = {}                    # push result per device fingerprint during this run
NOW_UTC = datetime.now(timezone.utc)


def log(msg: str) -> None:
    print(msg, flush=True)
    if msg.startswith("Push"):
        LAST["push"] = msg
    elif msg.startswith("E-mail"):
        LAST["email"] = msg
    if msg.startswith(("Push", "E-mail", "Test alert", "Alerts", "Pre-alert")):
        REPORT.append(msg)


def write_summary(extra: str) -> None:
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not path:
        return
    lines = ["### Alertes", ""] + [f"- {m}" for m in REPORT] + ["", extra]
    with open(path, "a", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")


def safe_name(symbol_id: str) -> str:
    return re.sub(r"[^A-Za-z0-9]", "_", symbol_id)


def site_url() -> str:
    url = os.environ.get("SITE_URL", "").strip()
    if url:
        return url if url.endswith("/") else url + "/"
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    if "/" in repo:
        owner, name = repo.split("/", 1)
        if name.lower() == f"{owner.lower()}.github.io":
            return f"https://{owner.lower()}.github.io/"
        return f"https://{owner.lower()}.github.io/{name}/"
    return ""


# ---------------------------------------------------------------------------
# Signal engine (pure functions, unit-tested in tests/test_signals.py)
# ---------------------------------------------------------------------------

def sma(values: list[float], length: int = SMA_LEN) -> list[float | None]:
    """Simple moving average, None until `length` bars exist (same as ta.sma)."""
    out: list[float | None] = [None] * len(values)
    window = 0.0
    for i in range(length - 1, len(values)):
        if (i - length + 1) % 500 == 0:  # exact resum regularly, no floating drift
            window = sum(values[i - length + 1 : i + 1])
        else:
            window += values[i] - values[i - length]
        out[i] = window / length
    return out


def ema(values: list[float], length: int = EMA_LEN) -> list[float | None]:
    """Exponential moving average, alpha = 2 / (length + 1), as ta.ema. Seeded with the simple average of
    the first `length` bars (None before). The seed only affects the first few hundred bars: with decades of
    history the values are identical to TradingView's."""
    out: list[float | None] = [None] * len(values)
    if len(values) < length:
        return out
    a = 2 / (length + 1)
    e = sum(values[:length]) / length
    out[length - 1] = e
    for i in range(length, len(values)):
        e = a * values[i] + (1 - a) * e
        out[i] = e
    return out


def signals(closes: list[float], dma: list[float | None]) -> list[int]:
    """Return +1 on an Uptrend() bar, -1 on a Downtrend() bar, 0 otherwise."""
    events = [0] * len(closes)
    buy_uniq = 0
    sell_uniq = 0
    for i in range(1, len(closes)):
        c, d = closes[i], dma[i]
        pc, pd = closes[i - 1], dma[i - 1]
        if d is None or pd is None:
            continue
        buy = c >= d and pc >= pd and c >= pc
        sell = c < d and pc < pd and c < pc
        if buy:
            buy_uniq += 1
            sell_uniq = 0
        if sell:
            sell_uniq += 1
            buy_uniq = 0
        if buy and buy_uniq == 1:
            events[i] = 1
        elif sell and sell_uniq == 1:
            events[i] = -1
    return events


def session_status(last_bar: date, session: str, now_utc: datetime) -> tuple[bool, float | None]:
    """Return (provisional, minutes_to_close) for the last daily bar."""
    tz_name, close_t, final_t = SESSIONS[session]
    local = now_utc.astimezone(ZoneInfo(tz_name))
    if session == "24h":
        return last_bar >= local.date(), None
    if last_bar < local.date():
        return False, None
    provisional = local.time() < final_t
    close_dt = datetime.combine(local.date(), close_t, ZoneInfo(tz_name))
    minutes = (close_dt - local).total_seconds() / 60
    return provisional, minutes


# ---------------------------------------------------------------------------
# Data fetch
# ---------------------------------------------------------------------------

def fetch_yahoo(ticker: str, years: int):
    import yfinance as yf

    last_err = None
    for attempt in range(3):
        try:
            df = yf.Ticker(ticker).history(period="max", interval="1d", auto_adjust=False, actions=False)
            df = df.dropna(subset=["Close"])
            if len(df) == 0:
                raise ValueError("empty history")
            rows = []
            for idx, r in df.iterrows():
                o, h, l, c = (float(r[k]) for k in ("Open", "High", "Low", "Close"))
                if not all(math.isfinite(x) for x in (o, h, l, c)) or c <= 0:
                    continue
                if o <= 0:  # some indices report 0 open on old bars
                    o = h = l = c
                rows.append((idx.date(), o, h, l, c))
            # Deduplicate dates (keep last) and sort.
            dedup = {}
            for row in rows:
                dedup[row[0]] = row
            return sorted(dedup.values(), key=lambda x: x[0])
        except Exception as exc:  # network or parsing error, retry
            last_err = exc
            time.sleep(3 * (attempt + 1))
    raise RuntimeError(f"{ticker}: {type(last_err).__name__}")


def fetch_previous(url: str, fname: str):
    """Fallback: reuse the file currently published on the site."""
    if not url:
        return None
    import requests

    try:
        resp = requests.get(f"{url}data/sym/{fname}.json", timeout=20)
        if resp.status_code == 200:
            return resp.json()
    except Exception:
        pass
    return None


def build_symbol(sym: dict, rows, years: int, now_utc: datetime) -> dict:
    dp = sym.get("dp", 2)
    closes = [r[4] for r in rows]
    dma = sma(closes)
    ev = signals(closes, dma)
    ema_l = ema(closes)
    ev_e = signals(closes, ema_l)
    provisional, _ = session_status(rows[-1][0], sym["session"], now_utc)
    cutoff = rows[-1][0] - timedelta(days=365 * years + 5)
    out_rows = []
    for i, r in enumerate(rows):
        if r[0] < cutoff:
            continue
        out_rows.append([
            r[0].isoformat(),
            round(r[1], dp), round(r[2], dp), round(r[3], dp), round(r[4], dp),
            None if dma[i] is None else round(dma[i], dp + 2),
            ev[i],
            None if ema_l[i] is None else round(ema_l[i], dp + 2),
            ev_e[i],
        ])
    return {
        "id": sym["id"],
        "name": sym["name"],
        "dp": dp,
        "provisional": provisional,
        "rows": out_rows,
    }


def col(row: list, i: int):
    """Column of a data row; files published before the 60 EMA have no EMA columns."""
    return row[i] if len(row) > i else None


def filter_stats(rows: list, f: str, provisional: bool) -> dict:
    li, si = FILTERS[f]["line"], FILTERS[f]["sig"]
    last, prev = rows[-1], rows[-2] if len(rows) > 1 else rows[-1]
    c, v, pv = last[4], col(last, li), col(prev, li)
    evt = None
    for r in reversed(rows):
        if col(r, si):
            evt = {"date": r[0], "type": "BUY" if r[si] > 0 else "SELL"}
            break
    if evt and evt["date"] == last[0]:
        evt["provisional"] = provisional
    return {"v": v, "up": v is not None and pv is not None and v >= pv,
            "dist": (c / v - 1) * 100 if v else None, "above": v is not None and c >= v, "ev": evt}


def summarize(data: dict, section: str, stale: bool) -> dict:
    rows = data["rows"]
    last, prev = rows[-1], rows[-2] if len(rows) > 1 else rows[-1]
    c, p = last[4], prev[4]
    fs = {f: filter_stats(rows, f, data["provisional"]) for f in FILTERS}
    s0 = fs["sma200"]
    return {
        "id": data["id"], "name": data["name"], "section": section, "dp": data["dp"],
        "date": last[0], "last": c, "prev": p,
        "chg": c - p, "chgPct": (c / p - 1) * 100 if p else 0,
        # 200 SMA fields kept under their original names; every filter is in "f"
        "sma": s0["v"], "smaUp": s0["up"], "distPct": s0["dist"], "above": s0["above"], "lastEvent": s0["ev"],
        "f": fs,
        "provisional": data["provisional"], "stale": stale,
        "file": safe_name(data["id"]),
    }


# ---------------------------------------------------------------------------
# Alerts
# ---------------------------------------------------------------------------

def fmt_num(x: float, dp: int = 2) -> str:
    return f"{x:,.{dp}f}".replace(",", " ")


def fmt_date(iso: str) -> str:
    y, m, d = iso.split("-")
    return f"{d}/{m}/{y}"


def send_email(subject: str, body: str) -> bool:
    host = os.environ.get("SMTP_HOST", "").strip()
    user = os.environ.get("SMTP_USER", "").strip()
    pwd = os.environ.get("SMTP_PASSWORD", "").strip()
    to = os.environ.get("ALERT_EMAIL_TO", "").strip()
    missing = [n for n, v in (("SMTP_HOST", host), ("SMTP_USER", user), ("SMTP_PASSWORD", pwd), ("ALERT_EMAIL_TO", to)) if not v]
    if missing:
        log(f"E-mail: not configured, missing secret(s) {', '.join(missing)}")
        return False
    if "gmail" in host.lower():
        pwd = pwd.replace(" ", "")  # Gmail shows app passwords in groups of four
    try:
        port = int(re.sub(r"\D", "", os.environ.get("SMTP_PORT", "")) or 465)
    except ValueError:
        port = 465
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = user
    msg["To"] = to
    msg.set_content(body)
    ctx = ssl.create_default_context()
    # Try the configured port first, then the other standard encrypted mode.
    attempts = [port] + [p for p in (465, 587) if p != port]
    for p in attempts:
        mode = "SSL" if p == 465 else "STARTTLS"
        stage = "connect"
        try:
            if mode == "SSL":
                s = smtplib.SMTP_SSL(host, p, context=ctx, timeout=30)
            else:
                s = smtplib.SMTP(host, p, timeout=30)
            with s:
                if mode == "STARTTLS":
                    stage = "starttls"
                    s.ehlo()
                    s.starttls(context=ctx)  # never send credentials in plaintext
                    s.ehlo()
                stage = "login"
                s.login(user, pwd)
                stage = "send"
                s.send_message(msg)
            log(f"E-mail: sent (port {p}, {mode})")
            return True
        except smtplib.SMTPAuthenticationError:
            log(f"E-mail: login refused on port {p} ({mode}): check SMTP_USER and the app password in SMTP_PASSWORD")
            return False  # another port will not fix wrong credentials
        except Exception as exc:
            log(f"E-mail: failed on port {p} ({mode}) at step '{stage}' ({type(exc).__name__})")
    return False


def vapid_public_key() -> str | None:
    key = os.environ.get("VAPID_PRIVATE_KEY", "").strip()
    if not key:
        return None
    try:
        from py_vapid import Vapid
        from cryptography.hazmat.primitives import serialization

        v = Vapid.from_string(key)
        raw = v.public_key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        return base64.urlsafe_b64encode(raw).decode().rstrip("=")
    except Exception as exc:
        log(f"Push: invalid VAPID_PRIVATE_KEY ({type(exc).__name__})")
        return None


def device_id(sub: dict) -> str:
    """Short fingerprint of a push subscription (SHA-256 of its endpoint). Published on the site so the app
    can tell whether this phone is the one registered on GitHub; the endpoint itself is never published."""
    return hashlib.sha256(str(sub.get("endpoint", "")).encode()).hexdigest()[:16]


def push_subscriptions(quiet: bool = False) -> list[dict] | None:
    """Subscriptions from the WEBPUSH_SUBSCRIPTION secret: a list, or None when missing or invalid."""
    raw = os.environ.get("WEBPUSH_SUBSCRIPTION", "").strip()
    if not raw:
        return None
    try:
        subs = json.loads(raw)
    except json.JSONDecodeError:
        if not quiet:
            log("Push: WEBPUSH_SUBSCRIPTION is not valid JSON")
        return None
    subs = [subs] if isinstance(subs, dict) else subs
    return [s for s in subs if isinstance(s, dict) and s.get("endpoint")] if isinstance(subs, list) else None


def send_push(title: str, body: str, url: str, only: set[str] | None = None) -> tuple[bool, bool]:
    """Return (sent_to_at_least_one, a_subscription_expired). "only" limits the devices, by fingerprint."""
    key = os.environ.get("VAPID_PRIVATE_KEY", "").strip()
    raw = os.environ.get("WEBPUSH_SUBSCRIPTION", "").strip()
    if not (key and raw):
        miss = [n for n, v in (("VAPID_PRIVATE_KEY", key), ("WEBPUSH_SUBSCRIPTION", raw)) if not v]
        log(f"Push: not configured, missing secret(s) {', '.join(miss)}")
        return False, False
    subs = push_subscriptions()
    if not subs:
        if subs is not None:
            log("Push: WEBPUSH_SUBSCRIPTION holds no subscription")
        return False, False
    from pywebpush import WebPushException, webpush

    sent, expired = False, False
    # VAPID contact: the site origin (no personal e-mail sent to push services).
    from urllib.parse import urlsplit
    parts = urlsplit(url)
    claims_sub = f"https://{parts.netloc}" if parts.scheme == "https" and parts.netloc else "https://github.com"
    for i, sub in enumerate(subs, 1):
        if only is not None and device_id(sub) not in only:
            continue
        try:
            webpush(
                subscription_info=sub,
                data=json.dumps({"title": title, "body": body, "url": url}),
                vapid_private_key=key,
                vapid_claims={"sub": claims_sub},
                ttl=86400,
            )
            sent = True
            PUSH_DEV[device_id(sub)] = "ok"
            log(f"Push: sent to device {i}")
        except WebPushException as exc:
            status = getattr(exc.response, "status_code", None)
            if status in (404, 410):
                expired = True
                PUSH_DEV[device_id(sub)] = "expired"
                log(f"Push: device {i} subscription expired")
            else:
                PUSH_DEV[device_id(sub)] = "fail"
                log(f"Push: device {i} failed (HTTP {status})")
        except Exception as exc:
            PUSH_DEV[device_id(sub)] = "fail"
            log(f"Push: device {i} failed ({type(exc).__name__})")
    return sent, expired


def _status(ok: bool, channel: str) -> str:
    if ok:
        return "ok"
    return "off" if "not configured" in LAST[channel] else "fail"


def notify(title: str, body: str, url: str, sym: str = "", kind: str = "") -> bool:
    """Send by push then e-mail. A failing channel is reported through the other one."""
    LAST["push"] = LAST["email"] = ""
    pushed, expired = send_push(title, body, url)
    push_st = _status(pushed, "push")
    extra = ""
    if expired:
        extra = ("\n\nLes notifications push de ton téléphone ont expiré. Ouvre l'app, "
                 "onglet Alertes, réactive-les et remplace le secret WEBPUSH_SUBSCRIPTION.")
    elif push_st == "fail":
        extra = "\n\nAttention : la notification push n'a pas pu être envoyée. Détail dans l'onglet Alertes de l'app."
    mailed = send_email(title, body + f"\n\n{url}" + extra)
    mail_st = _status(mailed, "email")
    if mail_st == "fail" and pushed:
        send_push("Alertes : e-mail en échec", "L'e-mail d'alerte n'a pas pu être envoyé. Vérifie l'onglet Alertes de l'app.", url)
    stamp = NOW_UTC.isoformat(timespec="seconds")
    for ch, st in (("push", push_st), ("email", mail_st)):
        if st != "off":
            HEALTH[ch] = {"status": st, "t": stamp, "detail": LAST[ch][:160] if st == "fail" else ""}
        else:
            HEALTH[ch] = {"status": "off", "t": stamp, "detail": ""}
    HISTORY.append({"t": stamp, "sym": sym, "kind": kind, "title": title, "push": push_st, "email": mail_st})
    if push_st == "fail" and kind != "TEST":
        MISSED.append({"t": stamp, "title": title})
    return pushed or mailed


def welcome_devices(state: dict, url: str) -> None:
    """Confirm a newly registered phone by push, and deliver the alerts its old subscription missed.
    Without this, a phone registered again stays unverified until the next signal, and what was sent
    while it was disconnected is only in the e-mails."""
    subs = push_subscriptions(quiet=True) or []
    devs, missed = state.get("_push_dev", {}), state.get("_missed", [])
    ids = {device_id(x) for x in subs}
    new = {i for i in ids if i not in devs}
    # An expired subscription never comes back; a temporary failure is worth another try.
    targets = {i for i in ids if devs.get(i, {}).get("status") != "expired"} if missed else new
    if not targets or not os.environ.get("VAPID_PRIVATE_KEY", "").strip():
        return
    if missed:
        title = "1 alerte manquée" if len(missed) == 1 else f"{len(missed)} alertes manquées"
        body = "\n".join(f"{fmt_date(m['t'][:10])} : {m['title']}" for m in missed)
    elif os.environ.get("TEST_ALERT", "").lower() == "true":
        return      # the test alert itself confirms the phone
    else:
        title, body = "Notifications actives", "Ce téléphone est bien enregistré et recevra les alertes."
    LAST["push"] = ""
    sent, _ = send_push(title, body, url, targets)
    HEALTH["push"] = {"status": "ok" if sent else "fail", "t": NOW_UTC.isoformat(timespec="seconds"),
                      "detail": "" if sent else LAST["push"][:160]}
    if sent:
        state["_missed"] = []


def describe(s: dict, f: str = "sma200") -> str:
    dp, st = s["dp"], s["f"][f]
    return (f"Dernière clôture ({fmt_date(s['date'])}) {fmt_num(s['last'], dp)}, "
            f"{FILTERS[f]['label']} {fmt_num(st['v'], dp)}, écart {st['dist']:+.2f} %.")


def alert_map(cfg: dict) -> dict[str, str]:
    """Symbols that send alerts and their filter choice: "sma200", "ema60" or "both".
    "alert_symbols" is either {"SPX": "sma200", "NDQ": "ema60"} or a plain list (200 SMA, older configs);
    very old configs have a single "alert_symbol"."""
    raw = cfg.get("alert_symbols")
    if isinstance(raw, dict):
        items = list(raw.items())
    elif isinstance(raw, list):
        items = [(i, "sma200") for i in raw]
    else:
        items = [(cfg.get("alert_symbol", "SPX"), "sma200")]
    known = {x["id"] for sec in cfg["sections"] for x in sec["symbols"]}
    out: dict[str, str] = {}
    for sid, choice in items:
        if sid not in known:
            log(f"Alerts: unknown symbol '{sid}' in alert_symbols, ignored")
            continue
        if choice not in FILTERS and choice != "both":
            log(f"Alerts: unknown filter '{choice}' for {sid}, 200 SMA used")
            choice = "sma200"
        out.setdefault(sid, choice)
    return out


def filters_of(choice: str) -> list[str]:
    return list(FILTERS) if choice == "both" else [choice]


def process_alerts(summary: dict, data: dict, amap: dict, cfg: dict, state: dict, now_utc: datetime, url: str) -> None:
    if not amap:
        log("Alerts: no symbol selected in alert_symbols")
        return
    if os.environ.get("TEST_ALERT", "").lower() == "true":
        lines = []
        for sid, choice in amap.items():
            s = summary.get(sid)
            for f in filters_of(choice):
                lab = FILTERS[f]["label"]
                if s and s["f"][f]["v"] is not None:
                    trend = "au-dessus" if s["f"][f]["above"] else "en dessous"
                    lines.append(f"{sid} est {trend} de sa {lab}. {describe(s, f)}")
                else:
                    lines.append(f"{sid} ({lab}) : données indisponibles.")
        names = ", ".join(f"{sid} ({' + '.join(FILTERS[f]['label'] for f in filters_of(c))})" for sid, c in amap.items())
        ok = notify("Test d'alerte", "Les alertes fonctionnent pour : " + names + ".\n" + "\n".join(lines), url,
                    ",".join(amap), "TEST")
        log(f"Test alert: {'delivered' if ok else 'not delivered'}")
    for sid, choice in amap.items():
        s, d = summary.get(sid), data.get(sid)
        if not s or not d or s.get("stale") or s.get("sma") is None:
            log(f"Alerts: {sid} data unavailable this run, no alert evaluated")
            st = state.setdefault(sid, {})
            today = NOW_UTC.date().isoformat()
            if st.get("data_alert") != today:      # at most one warning per day
                notify(f"{sid} : données indisponibles",
                       f"Les cours de {sid} n'ont pas pu être mis à jour. Ses alertes sont suspendues "
                       "jusqu'au retour des données.", url, sid, "DATA")
                st["data_alert"] = today
            continue
        for f in filters_of(choice):
            process_filter(sid, f, s, d, cfg, state, now_utc, url)


def process_filter(sid: str, f: str, s: dict, d: dict, cfg: dict, state: dict, now_utc: datetime, url: str) -> None:
    li, si, lab = FILTERS[f]["line"], FILTERS[f]["sig"], FILTERS[f]["label"]
    if s["f"][f]["v"] is None:
        log(f"Alerts: {sid} {lab} not available yet, no alert evaluated")
        return
    sym_cfg = next(x for sec in cfg["sections"] for x in sec["symbols"] if x["id"] == sid)
    rows = d["rows"]
    # The 200 SMA keeps the original state key, so its alert memory carries over.
    st = state.setdefault(sid if f == "sma200" else f"{sid}|{f}", {})
    tag = f" ({lab})"

    confirmed = rows[:-1] if d["provisional"] else rows
    last_evt = next(((r[0], r[si]) for r in reversed(confirmed) if col(r, si)), None)
    if last_evt:
        key = f"{last_evt[0]}:{'BUY' if last_evt[1] > 0 else 'SELL'}"
        recent_dates = [r[0] for r in confirmed[-10:]]  # catch up after missed runs
        if st.get("last_event") != key:
            first_run = "last_event" not in st
            if (not first_run and last_evt[0] in recent_dates) or (first_run and last_evt[0] == confirmed[-1][0]):
                kind = "ACHAT" if last_evt[1] > 0 else "VENTE"
                sentence = (f"repasse au-dessus de sa {lab}" if last_evt[1] > 0 else f"casse sa {lab}")
                body = (f"Signal {kind} {lab} confirmé à la clôture du {fmt_date(last_evt[0])} : {sid} {sentence}. "
                        f"{describe(s, f)}")
                notify(f"{sid} : signal {kind}{tag}", body, url, sid, ("BUY" if last_evt[1] > 0 else "SELL") + "|" + f)
            else:
                log(f"Alerts: {sid} {lab} older signal recorded without alert")
            st["last_event"] = key

    # Proximity: confirmed close within X % of the filter line (one alert per approach)
    pct_zone = float(cfg.get("proximity_pct", 2))
    last_c = confirmed[-1] if confirmed else None
    if pct_zone > 0 and last_c and col(last_c, li):
        dist = (last_c[4] / last_c[li] - 1) * 100
        if abs(dist) <= pct_zone:
            if not st.get("near"):
                signal_today = last_evt is not None and last_evt[0] == last_c[0]
                if not signal_today:   # a crossing signal already covers this close
                    side, nxt = ("au-dessus", "VENTE si la baisse continue") if dist >= 0 else ("en dessous", "ACHAT si la hausse continue")
                    body = (f"{sid} clôture à {abs(dist):.2f} % {side} de sa {lab} le {fmt_date(last_c[0])} "
                            f"({fmt_num(last_c[4], s['dp'])} contre {fmt_num(last_c[li], s['dp'])}). "
                            f"Un signal {nxt} devient possible dans les prochaines séances.")
                    notify(f"{sid} : proche de la {lab}", body, url, sid, "NEAR|" + f)
                st["near"] = True
        elif abs(dist) > pct_zone * 1.25:     # leave the zone clearly before re-arming
            st["near"] = False

    # Pre-alert during the last part of the session
    if d["provisional"] and col(rows[-1], si):
        _, minutes = session_status(date.fromisoformat(rows[-1][0]), sym_cfg["session"], now_utc)
        if minutes is not None and 0 < minutes <= cfg.get("pre_alert_minutes", 75) and st.get("pre_alert") != rows[-1][0]:
            kind = "ACHAT" if rows[-1][si] > 0 else "VENTE"
            body = (f"Signal {kind} {lab} probable à la clôture de ce soir (dans {int(minutes)} min) si le cours tient. "
                    f"{describe(s, f)} Non confirmé tant que la séance n'est pas close.")
            notify(f"{sid} : pré-alerte {kind}{tag}", body, url, sid, "PRE|" + f)
            st["pre_alert"] = rows[-1][0]


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main() -> int:
    cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    state = json.loads(STATE.read_text(encoding="utf-8")) if STATE.exists() else {}
    now_utc = datetime.now(timezone.utc)
    url = site_url()
    years = int(cfg.get("history_years", 20))
    offline = os.environ.get("OFFLINE_SAMPLE")  # local testing only

    if SITE.exists():
        shutil.rmtree(SITE)
    shutil.copytree(WEB, SITE)
    (SITE / "data" / "sym").mkdir(parents=True, exist_ok=True)

    summary, data, missing = {}, {}, []
    for sec in cfg["sections"]:
        for sym in sec["symbols"]:
            fname = safe_name(sym["id"])
            stale = False
            try:
                if offline:
                    from sample_data import sample_rows  # type: ignore
                    rows = sample_rows(sym)
                else:
                    rows = fetch_yahoo(sym["yahoo"], years)
                    time.sleep(0.5)
                if len(rows) < 2:
                    raise RuntimeError("not enough data")
                built = build_symbol(sym, rows, years, now_utc)
                log(f"{sym['id']}: {len(rows)} bars, last {rows[-1][0].isoformat()}")
            except Exception as exc:
                built = fetch_previous(url, fname)
                if built:
                    stale = True
                    log(f"{sym['id']}: fetch failed ({exc}), previous data kept")
                else:
                    missing.append(sym["id"])
                    log(f"{sym['id']}: unavailable ({exc})")
                    continue
            (SITE / "data" / "sym" / f"{fname}.json").write_text(json.dumps(built, separators=(",", ":")), encoding="utf-8")
            data[sym["id"]] = built
            summary[sym["id"]] = summarize(built, sec["title"], stale)

    amap = alert_map(cfg)
    welcome_devices(state, url)
    process_alerts(summary, data, amap, cfg, state, now_utc, url)
    state["_missed"] = (state.get("_missed", []) + MISSED)[-10:]

    # Push devices registered on GitHub, by fingerprint, with their last known delivery status.
    devs = state.get("_push_dev", {})
    for k, v in PUSH_DEV.items():
        devs[k] = {"status": v, "t": now_utc.isoformat(timespec="seconds")}
    registered = [device_id(x) for x in (push_subscriptions(quiet=True) or [])]
    state["_push_dev"] = {k: v for k, v in devs.items() if k in registered}

    meta = {
        "generated": now_utc.isoformat(timespec="seconds"),
        "pushKey": vapid_public_key(),
        "alertSymbol": (list(amap) or ["SPX"])[0],
        "alertSymbols": list(amap),
        "alertFilters": amap,
        "filters": {k: v["label"] for k, v in FILTERS.items()},
        "pushDevices": [{"id": k, **state["_push_dev"].get(k, {"status": "unknown"})} for k in registered],
        "repo": os.environ.get("GITHUB_REPOSITORY", ""),
        "proximityPct": cfg.get("proximity_pct", 2),
        "health": {**state.get("_health", {}), **HEALTH},
        "history": list(reversed((state.get("_history", []) + HISTORY)[-20:])),
        "missing": missing,
        "sections": [{"title": s["title"], "ids": [x["id"] for x in s["symbols"] if x["id"] in summary]} for s in cfg["sections"]],
        "symbols": summary,
    }
    (SITE / "data" / "summary.json").write_text(json.dumps(meta, separators=(",", ":")), encoding="utf-8")
    state["_history"] = (state.get("_history", []) + HISTORY)[-50:]
    state.setdefault("_health", {}).update(HEALTH)
    state["_heartbeat"] = now_utc.strftime("%Y-%m")  # monthly commit keeps the schedule active
    STATE.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    log(f"Done: {len(summary)} symbols, {len(missing)} unavailable")
    if not REPORT:
        REPORT.append("No alert to send this run")
    write_summary(f"Symboles : {len(summary)} à jour" + (f", indisponibles : {', '.join(missing)}" if missing else ""))
    return 0 if summary else 1


if __name__ == "__main__":
    sys.exit(main())
