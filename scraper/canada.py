"""Канада: наличные курсы обменника VBCE (Vancouver Bullion & Currency Exchange) к канадскому доллару.

Страница https://www.vbce.ca/travel-rates рисует таблицу скриптом (данные приходят из закрытого API),
поэтому страницу открываем как обычный посетитель — в браузере без окна (Playwright + системный Chrome
на раннере GitHub) — и читаем уже отрисованную таблицу: две вкладки «Major» и «Exotic Currencies».
Столбцы: Currency | Country | Currency Unit | VBCE Buys At | VBCE Sells At (CAD за 1 единицу).
"""
from __future__ import annotations

import datetime as dt
import re

import os
URL = os.environ.get("VBCE_URL", "https://www.vbce.ca/travel-rates")   # подмена — только для тестов
MONTHS = {m: i + 1 for i, m in enumerate("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split())}

EXTRACT_JS = """() => [...document.querySelectorAll('table tr')].slice(1)
  .map(tr => [...tr.children].map(c => c.innerText.replace(/\\s+/g, ' ').trim()))"""


def parse_updated(text: str) -> tuple[str | None, str | None]:
    """«Last updated: Dec 1, 2026, 8:38:17 AM PST» → ISO с поясом Ванкувера."""
    m = re.search(r"Last updated:\s*([A-Z][a-z]{2})[a-z]*\.? (\d{1,2}),? (\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp])\.?\s?[Mm]\.?\s*(P[SD]T|UTC|GMT)?", text)
    if not m:
        return None, None
    mon, day, year = MONTHS.get(m.group(1)), int(m.group(2)), int(m.group(3))
    hh, mm = int(m.group(4)) % 12 + (12 if m.group(7).upper() == "P" else 0), int(m.group(5))
    off = {"PDT": -7, "PST": -8, "UTC": 0, "GMT": 0}.get(m.group(8) or "PST", -8)
    tz = dt.timezone(dt.timedelta(hours=off))
    d = dt.datetime(year, mon, day, hh, mm, tzinfo=tz)
    return m.group(0).replace("Last updated:", "").strip(), d.isoformat()


def rows_to_currencies(rows: list[list[str]], iso: set[str]) -> dict:
    out = {}
    for r in rows:
        if len(r) < 6:
            continue
        code, country, unit = r[1].upper(), r[2], r[3]
        try:
            buy, sell = float(r[4].replace(",", "")), float(r[5].replace(",", ""))
        except ValueError:
            continue
        if code not in iso or not (0 < buy <= sell) or code in out:
            continue
        out[code] = {"name": f"{country} {unit}".strip(), "per": 1, "tiers": [{"from": 1, "buy": buy, "sell": sell}]}
    return out


def fetch_and_parse(log, iso: set[str]) -> dict:
    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        try:
            browser = p.chromium.launch(channel="chrome", headless=True)   # Chrome уже стоит на раннере
        except Exception:  # noqa: BLE001
            browser = p.chromium.launch(headless=True)
        # формат даты на странице зависит от языка и часового пояса браузера — фиксируем ванкуверские
        ctx = browser.new_context(locale="en-US", timezone_id="America/Vancouver")
        page = ctx.new_page()
        page.goto(URL, wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("document.querySelectorAll('table tr').length > 5", timeout=45000)
        rows = page.evaluate(EXTRACT_JS)
        try:   # время обновления подгружается чуть позже таблицы («Last updated: loading...»)
            page.wait_for_function(
                "/Last updated:\\s*[A-Z][a-z]{2}/.test(document.body.innerText)", timeout=20000)
        except Exception:  # noqa: BLE001
            pass
        body = page.inner_text("body")
        try:
            page.get_by_role("button", name=re.compile("Exotic", re.I)).click(timeout=5000)
            page.wait_for_timeout(1500)
            rows += page.evaluate(EXTRACT_JS)
        except Exception as e:  # noqa: BLE001
            log("WARN Канада: вкладка Exotic не открылась:", e)
        browser.close()

    cur = rows_to_currencies(rows, iso)
    label, updated_at = parse_updated(body)
    if not updated_at:
        i = body.lower().find("updated")
        log("DEBUG Канада: дата не распознана, рядом с 'updated':", body[max(0, i - 60): i + 120].replace("\n", " ") if i >= 0 else "(нет)")
    o = {
        "id": "ca-vbce",
        "name": "VBCE (Vancouver Bullion & Currency Exchange)",
        "short": "Ванкувер",
        "city": "Ванкувер",
        "url": URL,
        "base": "CAD",
        "kind": "exchange",
        "updated_label": label,
        "updated_at": updated_at,
        "fee_base": None,
        "notes": ["Курс обменника VBCE для наличных, комиссии нет. Филиалы в Ванкувере и округе."],
        "currencies": cur,
    }
    errs = validate(o)
    if errs:
        log(f"DEBUG Канада: строк {len(rows)}, первые:", rows[:3])
        raise ValueError("; ".join(errs))
    usd = cur["USD"]["tiers"][0]
    log(f"Канада (VBCE): {len(cur)} валют, USD {usd['buy']}/{usd['sell']}, обновлено {label}")
    return o


def validate(o: dict) -> list[str]:
    errs, cur = [], o["currencies"]
    for must in ("USD", "EUR"):
        if must not in cur:
            errs.append(f"нет {must}")
    usd = cur.get("USD")
    if usd and not (1.0 < usd["tiers"][0]["buy"] < 2.0):
        errs.append(f"USD вне разумного диапазона: {usd['tiers'][0]}")
    return errs
