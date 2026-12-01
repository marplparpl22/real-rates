#!/usr/bin/env python3
"""Сборщик курсов: наличные курсы обменника + справочные курсы ЦБ РФ / ЕЦБ.

Источники:
  * https://ligovka.ru/pda/   — Центр обмена СКВ «Лиговский» (СПб): наличные, покупка/продажа по ступеням
  * israel.py                 — банк Мизрахи-Тфахот: наличные курсы к шекелю
  * рыночный курс ~160 валют  — медиана currency-api (jsDelivr), open.er-api.com и Frankfurter

Результат: docs/rates.json. Файл перезаписывается только если данные изменились
(поля generated_at / fetched_at не считаются изменением), чтобы не плодить коммиты.

Код выхода 1 — страница обменника не разобралась (GitHub пришлёт письмо о падении workflow).
Справочные источники не критичны: при ошибке остаются прошлые значения.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import pathlib
import re
import sys
import urllib.request

from bs4 import BeautifulSoup, Comment, NavigableString, Tag

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT / "docs" / "rates.json"

LIGOVKA_URL = "https://ligovka.ru/pda/"
# Рыночный (межбанковский) курс — медиана нескольких бесплатных источников, база USD
OPEN_ER_URL = "https://open.er-api.com/v6/latest/USD"
# Сводные курсы центробанков по ~200 валютам (Frankfurter) — один из голосов медианы
FRANKFURTER_RATES = "https://api.frankfurter.dev/v2/rates?base=USD"
FRANKFURTER_CURRENCIES = "https://api.frankfurter.dev/v2/currencies"
# Запасной источник (рыночный курс, 200+ валют, CDN jsDelivr / Cloudflare Pages)
FAWAZ_URLS = [
    "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json",
    "https://latest.currency-api.pages.dev/v1/currencies/usd.json",
]

# Действующие валюты ISO 4217 — фильтр от металлов, крипты и устаревших кодов
ISO_ACTIVE = set("""
AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD
CAD CDF CHF CLP CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD
GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT
LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR
NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP
STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XCG
XOF XPF YER ZAR ZMW ZWG
""".split())

UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
)
MSK = dt.timezone(dt.timedelta(hours=3))
MONTHS = {
    "января": 1, "февраля": 2, "марта": 3, "апреля": 4, "мая": 5, "июня": 6,
    "июля": 7, "августа": 8, "сентября": 9, "октября": 10, "ноября": 11, "декабря": 12,
}

CODE_RE = re.compile(r"(?<![A-Za-z])([A-Z]{3})(\*?)(?![A-Za-z])")
CROSS_RE = re.compile(r"(?<![A-Za-z])([A-Z]{3})\s*/\s*([A-Z]{3})(?![A-Za-z])")
NUM_RE = re.compile(r"\d+(?:[.,]\d+)?")
NOTE_PATTERNS = [
    re.compile(r"За\s+при[её]м[^!.]*[!.]"),
    re.compile(r"Комиссионн\w*\s+сбор[^!]*?\d+\s*руб\w*\.?"),
    re.compile(r"При\s+обмене[^.!]*паспорт\w*[.!]?"),
]


def log(*a):
    print(*a, file=sys.stderr)


def http_get(url: str, timeout: int = 30) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "ru,en;q=0.8"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def norm(s: str) -> str:
    return re.sub(r"\s+", " ", s.replace("\xa0", " ")).strip()


def parse_num(s: str) -> float | None:
    s = s.replace("\xa0", "").replace(" ", "").replace(",", ".")
    return float(s) if re.fullmatch(r"\d+(?:\.\d+)?", s) else None


# ---------------------------------------------------------------- Ligovka ----

def iter_segments(soup: BeautifulSoup):
    """Обходит документ по порядку и отдаёт пары (текст_перед_таблицей, таблица).

    Заголовок блока валюты — это весь текст (вне таблиц) между предыдущей таблицей и текущей.
    Такой подход не зависит от CSS-классов и переживает мелкие изменения вёрстки.
    """
    buf: list[str] = []
    root = soup.body or soup
    for el in root.descendants:
        if isinstance(el, Tag):
            if el.name == "table" and el.find_parent("table") is None:
                yield norm(" ".join(buf)), el
                buf = []
            elif el.name in ("br", "p", "div", "li"):
                buf.append(" ")
            continue
        if isinstance(el, Comment) or not isinstance(el, NavigableString):
            continue
        if el.find_parent(["table", "script", "style", "noscript", "head"]) is not None:
            continue
        buf.append(str(el))
    yield norm(" ".join(buf)), None


def parse_tiers(table: Tag) -> list[dict]:
    tiers = []
    for tr in table.find_all("tr"):
        cells = [norm(c.get_text(" ", strip=True)) for c in tr.find_all(["td", "th"])]
        nums = [n for n in (parse_num(c) for c in cells) if n is not None]
        if len(nums) < 2:
            continue
        m = re.search(r"от\s*(\d[\d ]*)", " ".join(cells))
        tier_from = int(re.sub(r"\D", "", m.group(1))) if m else 1
        tiers.append({"from": tier_from, "buy": nums[0], "sell": nums[1]})
    tiers.sort(key=lambda t: t["from"])
    return tiers


def parse_updated(text: str, now: dt.datetime) -> tuple[str | None, str | None]:
    m = re.search(r"Последнее изменение курса\s*(\d{1,2})\s+([а-яё]+)\s+(\d{1,2}):(\d{2})", text, re.I)
    if not m:
        return None, None
    day, mon_name, hh, mm = int(m.group(1)), m.group(2).lower(), int(m.group(3)), int(m.group(4))
    mon = MONTHS.get(mon_name)
    label = f"{day:02d} {mon_name} {hh:02d}:{mm:02d}"
    if not mon:
        return label, None
    year = now.year
    cand = dt.datetime(year, mon, day, hh, mm, tzinfo=MSK)
    if cand > now + dt.timedelta(days=2):  # «31 декабря», прочитанное 1 января
        cand = cand.replace(year=year - 1)
    return label, cand.isoformat()


def parse_ligovka(html: str, now: dt.datetime | None = None) -> dict:
    now = now or dt.datetime.now(MSK)
    soup = BeautifulSoup(html, "html.parser")

    currencies: dict[str, dict] = {}
    special: dict[str, dict] = {}
    cross: dict[str, list] = {}
    outside_text: list[str] = []

    for header, table in iter_segments(soup):
        outside_text.append(header)
        if table is None:
            continue
        tiers = parse_tiers(table)
        if not tiers:
            continue
        cm = CROSS_RE.search(header)
        if cm:
            cross[f"{cm.group(1)}/{cm.group(2)}"] = tiers
            continue
        codes = list(CODE_RE.finditer(header))
        if not codes:
            log("WARN: таблица без кода валюты, заголовок:", header[:120])
            continue
        last = codes[-1]
        code = last.group(1) + last.group(2)
        name = norm(header[last.end():]) or code
        pm = re.search(r"\bза\s+(\d[\d ]*)\s*$", name)
        per = int(re.sub(r"\D", "", pm.group(1))) if pm else 1
        entry = {"name": name, "per": per, "tiers": tiers}
        if code.endswith("*"):
            special[code] = entry
        elif code not in currencies:
            currencies[code] = entry

    full_text = norm(" ".join(outside_text))
    label, updated_at = parse_updated(full_text, now)

    notes = []
    for rx in NOTE_PATTERNS:
        m = rx.search(full_text)
        if m:
            notes.append(norm(m.group(0)).replace(" !", "!"))
    fee = None
    fm = re.search(r"Комиссионн\w*\s+сбор[^0-9]{0,60}?(\d+)\s*руб", full_text)
    if fm:
        fee = int(fm.group(1))
    passport = None
    pm = re.search(r"свыше\s+([\d ]+)\s*руб[^.]*паспорт", full_text)
    if pm:
        passport = int(re.sub(r"\D", "", pm.group(1)))

    return {
        "id": "ligovka",
        "name": "Центр обмена СКВ «Лиговский»",
        "short": "Лиговка",
        "city": "Санкт-Петербург",
        "url": "https://ligovka.ru/",
        "base": "RUB",
        "updated_label": label,
        "updated_at": updated_at,
        "fee_rub": fee,
        "passport_over_rub": passport,
        "notes": notes,
        "currencies": currencies,
        "special": special,
        "cross": cross,
    }


def validate_office(o: dict) -> list[str]:
    errs = []
    cur = o["currencies"]
    for must in ("USD", "EUR"):
        if must not in cur:
            errs.append(f"нет {must}")
    if len(cur) < 5:
        errs.append(f"слишком мало валют: {len(cur)}")
    for code, c in cur.items():
        for t in c["tiers"]:
            if not (0 < t["buy"] <= t["sell"]):
                errs.append(f"{code}: покупка {t['buy']} > продажа {t['sell']}")
    usd = cur.get("USD")
    if usd and not (20 < usd["tiers"][0]["buy"] < 500):
        errs.append(f"USD вне разумного диапазона: {usd['tiers'][0]}")
    return errs


# ---------------------------------------------------------------- market ----

def fetch_open_er() -> dict | None:
    """ExchangeRate-API, открытый эндпоинт без ключа: {result, time_last_update_utc, rates}."""
    try:
        from email.utils import parsedate_to_datetime
        d = json.loads(http_get(OPEN_ER_URL))
        if d.get("result") != "success":
            raise ValueError(d.get("result"))
        per_usd = {k: float(v) for k, v in d["rates"].items() if k in ISO_ACTIVE and v > 0}
        per_usd["USD"] = 1.0
        date = None
        if d.get("time_last_update_utc"):
            date = parsedate_to_datetime(d["time_last_update_utc"]).date().isoformat()
        return {"per_usd": per_usd, "date": date}
    except Exception as e:  # noqa: BLE001
        log("WARN open.er-api:", e)
        return None


def fetch_frankfurter() -> dict | None:
    """Сводные курсы центробанков. Ответ: [{date, base, quote, rate}, ...]."""
    try:
        rows = json.loads(http_get(FRANKFURTER_RATES))
        per_usd, dates = {}, {}
        for r in rows:
            base, quote = str(r.get("base", "")).upper(), str(r.get("quote", "")).upper()
            if base == "USD" and r.get("rate", 0) > 0:
                per_usd[quote] = float(r["rate"])
                dates[quote] = r.get("date")
        allowed = None
        try:
            cur = json.loads(http_get(FRANKFURTER_CURRENCIES))
            # по умолчанию API отдаёт только действующие валюты; end_date — дата последней публикации
            allowed = {str(c["iso_code"]).upper() for c in cur if c.get("type") == "currency"}
        except Exception as e:  # noqa: BLE001
            log("WARN Frankfurter currencies:", e)
        keep = lambda c: c in ISO_ACTIVE and (allowed is None or c in allowed)  # noqa: E731
        per_usd = {c: v for c, v in per_usd.items() if keep(c)}
        per_usd["USD"] = 1.0
        if len(per_usd) < 30:
            raise ValueError(f"слишком мало валют: {len(per_usd)}")
        latest = max((d for d in dates.values() if d), default=None)
        return {"per_usd": per_usd, "date": latest}
    except Exception as e:  # noqa: BLE001
        log("WARN Frankfurter v2:", e)
        return None


def fetch_fawaz() -> dict | None:
    for url in FAWAZ_URLS:
        try:
            d = json.loads(http_get(url))
            per_usd = {k.upper(): float(v) for k, v in d["usd"].items()
                       if k.upper() in ISO_ACTIVE and isinstance(v, (int, float)) and v > 0}
            per_usd["USD"] = 1.0
            return {"per_usd": per_usd, "date": d.get("date")}
        except Exception as e:  # noqa: BLE001
            log("WARN currency-api:", url, e)
    return None


def _median(xs: list[float]) -> float:
    xs = sorted(xs)
    n = len(xs)
    return xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2


def build_market(sources: list[tuple[str, dict | None]], outlier: float = 0.03) -> dict | None:
    """Рыночный курс: по каждой валюте медиана значений всех доступных источников.

    Значения, отличающиеся от медианы больше чем на `outlier` (3%), отбрасываются как
    устаревшие/ошибочные — затем медиана берётся заново по оставшимся.
    """
    votes: dict[str, list[tuple[str, float]]] = {}
    dates: dict[str, str | None] = {}
    for name, w in sources:
        if not w:
            continue
        dates[name] = w.get("date")
        for c, v in w["per_usd"].items():
            votes.setdefault(c, []).append((name, v))
    per_usd, nsrc, spread = {}, {}, {}
    for c, lst in votes.items():
        med = _median([v for _, v in lst])
        good = [v for _, v in lst if abs(v / med - 1) <= outlier] or [med]
        per_usd[c] = _median(good)
        nsrc[c] = len(good)
        if len(good) > 1:
            spread[c] = round((max(good) / min(good) - 1) * 100, 3)
    if len(per_usd) < 2:
        return None
    return {
        "kind": "market",
        "per_usd": {c: float(f"{v:.8g}") for c, v in sorted(per_usd.items())},
        "source": {c: "рынок" for c in sorted(per_usd)},
        "n_sources": dict(sorted(nsrc.items())),
        "spread_pct": dict(sorted(spread.items())),
        "dates": dates,
    }


def log_market_diag(sources, ref, codes=("RUB", "EUR", "CAD", "ILS", "GBP", "AZN", "EGP", "GYD")):
    """Таблица в лог: значения каждого источника и итог — чтобы видеть расхождения."""
    names = [n for n, w in sources if w]
    log("РЫНОК, единиц за 1 USD:", " | ".join(names), "| итог")
    for c in codes:
        row = [f"{w['per_usd'].get(c, float('nan')):.4f}" for _, w in sources if w]
        log(f"  {c}: " + " | ".join(row) + f" | {ref['per_usd'].get(c, float('nan')):.4f}")


# ------------------------------------------------------------------ main ----

VOLATILE = {"generated_at", "fetched_at"}


def strip_volatile(x):
    if isinstance(x, dict):
        return {k: strip_volatile(v) for k, v in x.items() if k not in VOLATILE}
    if isinstance(x, list):
        return [strip_volatile(v) for v in x]
    return x


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--html", help="разобрать локальный файл вместо скачивания (для тестов)")
    ap.add_argument("--save-html", help="сохранить скачанную страницу (для отладки)")
    ap.add_argument("--out", default=str(OUT))
    ap.add_argument("--no-reference", action="store_true")
    ap.add_argument("--force-all", action="store_true", help="забрать все источники, даже если недавно обновлялись")
    args = ap.parse_args()

    out_path = pathlib.Path(args.out)
    old = json.loads(out_path.read_text("utf-8")) if out_path.exists() else {}
    now_utc = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)

    if args.html:
        html = pathlib.Path(args.html).read_text("utf-8")
    else:
        raw = http_get(LIGOVKA_URL)
        if args.save_html:
            pathlib.Path(args.save_html).write_bytes(raw)
        html = raw.decode("utf-8", errors="replace")

    office = parse_ligovka(html)
    errs = validate_office(office)
    if errs:
        log("ОШИБКА разбора страницы обменника:", "; ".join(errs))
        return 1
    office["fetched_at"] = now_utc.isoformat()

    offices = [office]
    old_offices = {o.get("id"): o for o in (old.get("offices") or [])}

    # Канада — открывается в браузере без окна, поэтому не чаще раза в ~55 минут
    if not args.no_reference:
        prev = old_offices.get("ca-vbce")
        age_min = 1e9
        if prev and prev.get("fetched_at"):
            age_min = (now_utc - dt.datetime.fromisoformat(prev["fetched_at"])).total_seconds() / 60
        if age_min >= 55 or args.force_all:
            try:
                import canada
                ca = canada.fetch_and_parse(log, ISO_ACTIVE)
                ca["fetched_at"] = now_utc.isoformat()
                offices.append(ca)
            except Exception as e:  # noqa: BLE001
                log("WARN Канада (VBCE):", e)
                if prev:
                    offices.append(prev)
        elif prev:
            offices.append(prev)

    # Израиль — необязательный источник: при ошибке оставляем прошлые данные
    if not args.no_reference:
        try:
            import israel
            il = israel.fetch_and_parse(log)
            il["fetched_at"] = now_utc.isoformat()
            offices.append(il)
        except Exception as e:  # noqa: BLE001
            log("WARN Израиль (Мизрахи-Тфахот):", e)
            if "il-mizrahi" in old_offices:
                offices.append(old_offices["il-mizrahi"])

    reference = (old.get("reference") if old else None)
    if not args.no_reference:
        sources = [("currency-api", fetch_fawaz()),
                   ("open.er-api", fetch_open_er()),
                   ("Frankfurter", fetch_frankfurter())]
        market = build_market(sources)
        if market:
            log_market_diag(sources, market)
            reference = market

    data = {
        "schema": 1,
        "generated_at": now_utc.isoformat(),
        "offices": offices,
        "reference": reference,
    }

    if old and strip_volatile(old) == strip_volatile(data):
        log("Без изменений.")
        return 0
    out_path.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", "utf-8")
    usd = office["currencies"]["USD"]["tiers"][0]
    log(f"Записано: {len(office['currencies'])} валют, USD {usd['buy']}/{usd['sell']}, "
        f"курс от {office['updated_label']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
