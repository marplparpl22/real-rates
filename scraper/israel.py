"""Израиль: наличные курсы банка Мизрахи-Тфахот к шекелю.

Страница https://www.mizrahi-tefahot.co.il/brokerage/foreignexchange/ — таблица со столбцами:
  שם מטבע | יחידות מטבע | שער יציג | שער אחיד מזומן קניה | שער אחיד מזומן מכירה | העברות והמחאות קניה | … מכירה
Берём «מזומן קניה» (банк покупает валюту у клиента) и «מזומן מכירה» (банк продаёт клиенту).

Курс банка для наличных обычно чуть хуже, чем в частных обменниках (צ'יינג'), — это честный «худший вариант».
Парсер ищет столбцы по ивритским заголовкам, а если таблица устроена иначе — читает строки текста.
"""
from __future__ import annotations

import datetime as dt
import re

from bs4 import BeautifulSoup

from scrape import http_get, norm, parse_num

URL = "https://www.mizrahi-tefahot.co.il/brokerage/foreignexchange/"
IL_TZ = dt.timezone(dt.timedelta(hours=2))

# порядок важен: более длинные/конкретные названия раньше
HE_NAMES = [
    ('דולר ארה"ב', "USD"), ("דולר אמריקאי", "USD"), ("לירה שטרלינג", "GBP"), ('ליש"ט', "GBP"),
    ("כתר שוודי", "SEK"), ("פרנק שוויצרי", "CHF"), ("פרנק שויצרי", "CHF"), ("כתר נורבגי", "NOK"),
    ("כתר דני", "DKK"), ("דולר קנדי", "CAD"), ("דולר אוסטרלי", "AUD"), ("ין יפני", "JPY"),
    ("יין יפני", "JPY"), ("אירו", "EUR"), ("יורו", "EUR"), ("דולר הונג קונג", "HKD"),
    ("דולר סינגפור", "SGD"), ("דולר ניו זילנד", "NZD"), ("דולר ניו-זילנד", "NZD"),
    ("ראנד", "ZAR"), ("רנד", "ZAR"), ("יואן", "CNY"), ("רובל", "RUB"), ("דינר ירדני", "JOD"),
    ("לירה מצרית", "EGP"), ("לירה טורקית", "TRY"), ("זלוטי", "PLN"), ("פורינט", "HUF"),
    ("כתר צ", "CZK"), ("קורונה צ", "CZK"), ("רופי", "INR"), ("פזו מקסיקני", "MXN"),
    ("ריאל ברזילאי", "BRL"), ("באט", "THB"), ("וון", "KRW"),
]


def norm_he(s: str) -> str:
    s = re.sub(r"[״”“'׳`]", '"', s)
    return re.sub(r"\s+", " ", s).strip()


def code_for(name: str) -> str | None:
    n = norm_he(name)
    for he, code in HE_NAMES:
        if norm_he(he) in n:
            return code
    return None


def _grid(table) -> list[list[str]]:
    """Таблица → сетка строк с учётом colspan (для многоуровневых заголовков)."""
    rows = []
    for tr in table.find_all("tr"):
        row = []
        for c in tr.find_all(["td", "th"]):
            span = int(c.get("colspan", 1) or 1)
            row.extend([norm(c.get_text(" ", strip=True))] * span)
        if row:
            rows.append(row)
    return rows


def _detect_cols(header_rows: list[list[str]]) -> dict:
    width = max(len(r) for r in header_rows)
    labels = [" ".join(r[i] for r in header_rows if i < len(r)) for i in range(width)]
    cols = {}
    for i, t in enumerate(labels):
        if "מזומן" in t and "קני" in t and "buy" not in cols:
            cols["buy"] = i
        elif "מזומן" in t and "מכיר" in t and "sell" not in cols:
            cols["sell"] = i
        elif "יחיד" in t and "units" not in cols:
            cols["units"] = i
        elif "יציג" in t and "rep" not in cols:
            cols["rep"] = i
    return cols


def _from_tables(soup) -> dict:
    out = {}
    for table in soup.find_all("table"):
        g = _grid(table)
        if not g:
            continue
        # строки заголовка — подряд идущие строки без чисел в начале таблицы
        hdr = []
        for r in g:
            if any(parse_num(x) is not None for x in r):
                break
            hdr.append(r)
        if not hdr:
            continue
        cols = _detect_cols(hdr)
        if "buy" not in cols or "sell" not in cols:
            continue
        for r in g[len(hdr):]:
            code = code_for(r[0]) if r else None
            if not code:
                code = next((code_for(x) for x in r if code_for(x)), None)
            try:
                buy, sell = parse_num(r[cols["buy"]]), parse_num(r[cols["sell"]])
            except IndexError:
                continue
            if not code or not buy or not sell:
                continue
            units = parse_num(r[cols["units"]]) if "units" in cols and cols["units"] < len(r) else 1
            rep = parse_num(r[cols["rep"]]) if "rep" in cols and cols["rep"] < len(r) else None
            out.setdefault(code, {"name": r[0], "per": int(units or 1), "rep": rep,
                                  "tiers": [{"from": 1, "buy": buy, "sell": sell}]})
    return out


def _from_text(text: str) -> dict:
    """Запасной путь: «<название> <единицы> <יציג> <מזומן קניה> <מזומן מכירה> …» в одной строке."""
    out = {}
    t = norm_he(text)
    for he, code in HE_NAMES:
        if code in out:
            continue
        m = re.search(re.escape(norm_he(he)) + r"\s+(\d+)\s+(\d+\.\d+)\s+(\d+\.\d+)\s+(\d+\.\d+)", t)
        if m:
            units, rep, buy, sell = int(m.group(1)), float(m.group(2)), float(m.group(3)), float(m.group(4))
            out[code] = {"name": he, "per": units, "rep": rep, "tiers": [{"from": 1, "buy": buy, "sell": sell}]}
    return out


def parse(html: str) -> dict:
    soup = BeautifulSoup(html, "html.parser")
    for s in soup(["script", "style", "noscript"]):
        s.decompose()
    text = soup.get_text(" ", strip=True)
    cur = _from_tables(soup)
    how = "table"
    if len(cur) < 3:
        cur, how = _from_text(text), "text"
    m = re.search(r"לתאריך\s+(\d{1,2})/(\d{1,2})/(\d{4})", text)
    updated_at = label = None
    if m:
        d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        updated_at = dt.date(y, mo, d).isoformat()
        label = f"{d:02d}.{mo:02d}.{y}"
    return {
        "id": "il-mizrahi",
        "name": "Банк Мизрахи-Тфахот",
        "short": "Израиль",
        "city": "Израиль",
        "url": URL,
        "base": "ILS",
        "kind": "bank",
        "updated_label": label,
        "updated_at": updated_at,
        "fee_base": None,
        "notes": [
            "Курс банка для наличных. В частных обменниках (צ'יינג') обычно немного выгоднее.",
            "Банк может взять отдельную комиссию за обмен; уточняйте в отделении.",
        ],
        "currencies": cur,
        "_parsed_by": how,
    }


def validate(o: dict) -> list[str]:
    errs, cur = [], o["currencies"]
    for must in ("USD", "EUR"):
        if must not in cur:
            errs.append(f"нет {must}")
    for code, c in cur.items():
        t = c["tiers"][0]
        if not (0 < t["buy"] <= t["sell"]):
            errs.append(f"{code}: покупка {t['buy']} > продажа {t['sell']}")
    usd = cur.get("USD")
    if usd and not (2 < usd["tiers"][0]["buy"] / usd["per"] < 6):
        errs.append(f"USD вне разумного диапазона: {usd['tiers'][0]}")
    return errs


def fetch_and_parse(log) -> dict:
    html = http_get(URL).decode("utf-8", errors="replace")
    o = parse(html)
    errs = validate(o)
    if errs:
        # отладка в лог: что вообще есть на странице
        soup = BeautifulSoup(html, "html.parser")
        tables = soup.find_all("table")
        log(f"DEBUG Израиль: таблиц {len(tables)}, найдено валют {len(o['currencies'])} ({o['_parsed_by']})")
        for t in tables[:3]:
            log("DEBUG таблица:", norm(t.get_text(" | ", strip=True))[:600])
        idx = html.find("מזומן")
        log("DEBUG около 'מזומן':", norm(re.sub(r"<[^>]+>", " ", html[max(0, idx - 300): idx + 900])))
        raise ValueError("; ".join(errs))
    usd = o["currencies"]["USD"]["tiers"][0]
    log(f"Израиль: {len(o['currencies'])} валют ({o['_parsed_by']}), USD {usd['buy']}/{usd['sell']}, на {o['updated_label']}")
    o.pop("_parsed_by", None)
    return o
