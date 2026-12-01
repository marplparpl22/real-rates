#!/usr/bin/env python3
"""Сборщик курсов: наличные курсы обменника + справочные курсы ЦБ РФ / ЕЦБ.

Источники:
  * https://ligovka.ru/pda/            — Центр обмена СКВ «Лиговский» (СПб), покупка/продажа по ступеням суммы
  * https://www.cbr-xml-daily.ru/...   — зеркало официального курса ЦБ РФ (справочно)
  * https://api.frankfurter.dev/v1/... — курсы ЕЦБ (справочно, для валют, которых нет в обменнике, напр. ILS)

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
CBR_URLS = ["https://www.cbr-xml-daily.ru/daily_json.js"]
ECB_URLS = ["https://api.frankfurter.dev/v1/latest", "https://api.frankfurter.app/latest"]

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


# ------------------------------------------------------------- reference ----

def fetch_cbr() -> dict | None:
    for url in CBR_URLS:
        try:
            d = json.loads(http_get(url))
            per_unit = {k: v["Value"] / v["Nominal"] for k, v in d["Valute"].items()}
            return {"date": d.get("Date"), "rub_per_unit": per_unit}
        except Exception as e:  # noqa: BLE001
            log("WARN ЦБ:", url, e)
    return None


def fetch_ecb() -> dict | None:
    for url in ECB_URLS:
        try:
            d = json.loads(http_get(url))
            rates = dict(d["rates"])
            rates[d.get("base", "EUR")] = 1.0
            return {"date": d.get("date"), "per_eur": rates}
        except Exception as e:  # noqa: BLE001
            log("WARN ЕЦБ:", url, e)
    return None


def build_reference(cbr: dict | None, ecb: dict | None) -> dict | None:
    """Сводная таблица «сколько единиц валюты за 1 USD» + источник по каждой валюте."""
    per_usd: dict[str, float] = {}
    source: dict[str, str] = {}
    if ecb and "USD" in ecb["per_eur"]:
        usd = ecb["per_eur"]["USD"]
        for c, v in ecb["per_eur"].items():
            per_usd[c] = round(v / usd, 8)
            source[c] = "ЕЦБ"
    if cbr and "USD" in cbr["rub_per_unit"]:
        rub_usd = cbr["rub_per_unit"]["USD"]
        per_usd["RUB"] = round(rub_usd, 6)
        source["RUB"] = "ЦБ РФ"
        for c, rub in cbr["rub_per_unit"].items():
            if c not in per_usd and rub > 0:
                per_usd[c] = round(rub_usd / rub, 8)
                source[c] = "ЦБ РФ"
    if not per_usd:
        return None
    return {
        "per_usd": dict(sorted(per_usd.items())),
        "source": dict(sorted(source.items())),
        "cbr_date": cbr["date"] if cbr else None,
        "ecb_date": ecb["date"] if ecb else None,
    }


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

    reference = (old.get("reference") if old else None)
    if not args.no_reference:
        reference = build_reference(fetch_cbr(), fetch_ecb()) or reference

    data = {
        "schema": 1,
        "generated_at": now_utc.isoformat(),
        "offices": [office],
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
