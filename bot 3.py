"""
Polymarket US stop-loss bot, controlled from Telegram.

Commands:
  /stop <market-slug> <price>   sell your YES (long) position if the bid drops to <price>
                                e.g. /stop btc-100k 0.45
  /list                         show active stops
  /cancel <number>              remove a stop
  /test <market-slug>           dry-run: previews the sell order, sells nothing
  /debug <market-slug>          shows raw data from Polymarket (to troubleshoot)
  /help

Every few seconds the bot reads the best bid. If it is at or below your stop
price twice in a row, it sells your whole position with an immediate-or-cancel
limit order a few cents under the bid.

Only YES/long positions are supported in this first version.
"""
import json
import os
import time
from decimal import Decimal, ROUND_DOWN

import requests
from polymarket_us import PolymarketUS

TG_TOKEN = os.environ["TELEGRAM_TOKEN"]
TG_CHAT_ID = str(os.environ["TELEGRAM_CHAT_ID"])

client = PolymarketUS(
    key_id=os.environ["POLYMARKET_KEY_ID"],
    secret_key=os.environ["POLYMARKET_SECRET_KEY"],
)

CHECK_SECONDS = 5
SLIPPAGE = Decimal("0.05")   # sell up to 5 cents under the bid so the order fills
CONFIRM_HITS = 2             # bid must be at/below stop this many checks in a row
STATE_FILE = "stops.json"

stops = []  # each: {slug, stop, hits, last_fail}


# ---------- helpers ----------
def tg(method, **params):
    r = requests.post(f"https://api.telegram.org/bot{TG_TOKEN}/{method}",
                      json=params, timeout=60)
    return r.json()


def say(text):
    tg("sendMessage", chat_id=TG_CHAT_ID, text=text[:3900])


def save():
    with open(STATE_FILE, "w") as f:
        json.dump(stops, f)


def load():
    global stops
    try:
        with open(STATE_FILE) as f:
            stops = json.load(f)
    except Exception:
        stops = []


def num(x):
    """Pull a Decimal out of a number, string, or nested {'value': ...} dict."""
    if x is None:
        return None
    if isinstance(x, dict):
        for k in ("value", "px", "price", "amount"):
            if k in x:
                return num(x[k])
        return None
    try:
        return Decimal(str(x))
    except Exception:
        return None


def best_bid(slug):
    md = client.markets.bbo(slug).get("marketData", {})
    return num(md.get("bestBid"))


def find_position_size(obj, slug):
    """Search the positions response for this market and return the share count."""
    def size_of(d):
        for k in ("netPositionDecimal", "netPosition", "quantity", "qty"):
            v = num(d.get(k)) if isinstance(d, dict) else None
            if v is not None:
                return v
        return None

    if isinstance(obj, dict):
        if slug in obj and isinstance(obj[slug], dict):
            s = size_of(obj[slug])
            if s is not None:
                return s
        if obj.get("marketSlug") == slug or obj.get("slug") == slug:
            s = size_of(obj)
            if s is not None:
                return s
        for v in obj.values():
            r = find_position_size(v, slug)
            if r is not None:
                return r
    elif isinstance(obj, list):
        for v in obj:
            r = find_position_size(v, slug)
            if r is not None:
                return r
    return None


def sell_params(slug, size, bid):
    limit = max(Decimal("0.01"), bid - SLIPPAGE).quantize(Decimal("0.01"), rounding=ROUND_DOWN)
    return {
        "marketSlug": slug,
        "intent": "ORDER_INTENT_SELL_LONG",
        "type": "ORDER_TYPE_LIMIT",
        "price": {"value": str(limit), "currency": "USD"},
        "quantity": int(size),
        "tif": "TIME_IN_FORCE_IMMEDIATE_OR_CANCEL",
    }


# ---------- stop logic ----------
def check_stop(s):
    slug = s["slug"]
    bid = best_bid(slug)
    if bid is None:
        return False
    if bid > Decimal(s["stop"]):
        s["hits"] = 0
        return False

    s["hits"] += 1
    if s["hits"] < CONFIRM_HITS or time.time() - s["last_fail"] < 60:
        return False

    size = find_position_size(client.portfolio.positions(), slug)
    if size is None or int(size) <= 0:
        say(f"Stop hit on {slug} but I can't find a position to sell. Removing the stop.")
        return True

    try:
        order = client.orders.create(sell_params(slug, size, bid))
        say(f"STOP HIT: sell order sent for {int(size)} shares of {slug}. "
            f"Bid was {bid}, stop {s['stop']}. Check the app to confirm it filled.\n{str(order)[:500]}")
        return True
    except Exception as e:
        s["last_fail"] = time.time()
        say(f"Stop hit on {slug} but the sell FAILED: {e}. Will retry in 60s.")
        return False


# ---------- commands ----------
def handle(text):
    p = text.strip().split()
    cmd = p[0].lower() if p else ""
    try:
        if cmd == "/stop" and len(p) == 3:
            slug, price = p[1], Decimal(p[2])
            if not (Decimal(0) < price < Decimal(1)):
                raise ValueError("price must be between 0 and 1, like 0.45")
            bid = best_bid(slug)
            if bid is None:
                raise ValueError("couldn't read that market's price. Check the slug.")
            stops.append({"slug": slug, "stop": str(price), "hits": 0, "last_fail": 0})
            save()
            note = "  (Warning: current bid is already at/below your stop!)" if bid <= price else ""
            say(f"Stop set on {slug}: sell if the bid drops to {price} or below. Current bid: {bid}.{note}")
        elif cmd == "/list":
            say("\n".join(f"{i+1}. {s['slug']} stop {s['stop']}" for i, s in enumerate(stops))
                or "No active stops.")
        elif cmd == "/cancel" and len(p) == 2:
            stops.pop(int(p[1]) - 1)
            save()
            say("Stop removed.")
        elif cmd == "/test" and len(p) == 2:
            slug = p[1]
            size = find_position_size(client.portfolio.positions(), slug)
            bid = best_bid(slug)
            if size is None or bid is None:
                say(f"Couldn't read position ({size}) or bid ({bid}). Try /debug {slug}")
            else:
                params = sell_params(slug, size, bid)
                say(f"Dry run, nothing sold. Would send:\n{json.dumps(params)}\n\n"
                    f"Preview result:\n{str(client.orders.preview(params))[:1500]}")
        elif cmd == "/debug" and len(p) == 2:
            slug = p[1]
            say(f"BBO:\n{str(client.markets.bbo(slug))[:1200]}")
            say(f"POSITIONS:\n{str(client.portfolio.positions())[:2500]}")
        else:
            say("Commands:\n/stop <slug> <price>\n/list\n/cancel <number>\n"
                "/test <slug>\n/debug <slug>")
    except Exception as e:
        say(f"Couldn't do that: {e}")


def main():
    load()
    say(f"Stop-loss bot online. {len(stops)} active stop(s). Send /help.")
    offset = None
    while True:
        try:
            params = {"timeout": CHECK_SECONDS}   # long-poll doubles as the sleep
            if offset:
                params["offset"] = offset
            for u in tg("getUpdates", **params).get("result", []):
                offset = u["update_id"] + 1
                msg = u.get("message") or {}
                if str((msg.get("chat") or {}).get("id")) == TG_CHAT_ID and msg.get("text"):
                    handle(msg["text"])
        except Exception as e:
            print("telegram error:", e)
            time.sleep(CHECK_SECONDS)

        for s in list(stops):
            try:
                if check_stop(s):
                    stops.remove(s)
            except Exception as e:
                print("check error:", s["slug"], e)
        save()


if __name__ == "__main__":
    main()
