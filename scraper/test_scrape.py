"""Тест парсера на синтетической копии страницы. Запуск: python -m pytest scraper -q  (или python scraper/test_scrape.py)"""
import datetime as dt
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import scrape  # noqa: E402

FIX = pathlib.Path(__file__).parent / "fixtures" / "ligovka_sample.html"


def test_parse_sample():
    now = dt.datetime(2026, 12, 1, 18, 0, tzinfo=scrape.MSK)
    o = scrape.parse_ligovka(FIX.read_text("utf-8"), now)
    cur = o["currencies"]
    assert set(cur) == {"USD", "EUR", "CNY", "AMD", "CAD", "VND"}, cur.keys()
    assert cur["USD"]["tiers"] == [
        {"from": 1, "buy": 83.70, "sell": 85.00},
        {"from": 1000, "buy": 83.75, "sell": 84.95},
        {"from": 10000, "buy": 83.75, "sell": 84.95},
    ]
    assert cur["USD"]["name"] == "Доллар США (образца 2009г. и позднее)"
    assert cur["EUR"]["tiers"][2]["from"] == 10000
    assert cur["AMD"]["per"] == 100 and cur["VND"]["per"] == 10000 and cur["USD"]["per"] == 1
    assert cur["CNY"]["tiers"][1] == {"from": 10000, "buy": 12.62, "sell": 12.90}
    assert "USD*" in o["special"] and o["special"]["USD*"]["tiers"][0]["sell"] == 84.25
    assert set(o["cross"]) == {"EUR/USD", "USD/CNY"}
    assert o["updated_label"] == "01 декабря 17:14"
    assert o["updated_at"] == "2026-12-01T17:14:00+03:00"
    assert o["fee_rub"] == 20 and o["passport_over_rub"] == 40000
    assert any("250 рублей" in n for n in o["notes"]), o["notes"]
    assert scrape.validate_office(o) == []


def test_year_rollover():
    now = dt.datetime(2027, 1, 1, 0, 30, tzinfo=scrape.MSK)
    label, iso = scrape.parse_updated("Последнее изменение курса 31 декабря 21:05", now)
    assert iso == "2026-12-31T21:05:00+03:00"


# ---------------- рынок и Израиль
def test_market_median_and_outlier():
    a = {"date": "1", "per_usd": {"USD": 1, "ILS": 3.30, "RUB": 83.0}}
    b = {"date": "2", "per_usd": {"USD": 1, "ILS": 3.25, "RUB": 82.8}}
    c = {"date": "3", "per_usd": {"USD": 1, "ILS": 3.26, "RUB": 70.0}}   # RUB 70 — выброс
    m = scrape.build_market([("a", a), ("b", b), ("c", c)])
    assert m["per_usd"]["ILS"] == 3.26 and m["n_sources"]["ILS"] == 3
    assert m["per_usd"]["RUB"] == 82.9 and m["n_sources"]["RUB"] == 2       # выброс отброшен
    assert m["source"]["ILS"] == "рынок"


def test_israel_table_with_colspan():
    import israel
    o = israel.parse((pathlib.Path(__file__).parent / "fixtures" / "mizrahi_sample.html").read_text("utf-8"))
    cur = o["currencies"]
    assert set(cur) == {"USD", "EUR", "CAD", "GBP", "JPY"}, cur.keys()
    assert cur["USD"]["tiers"][0] == {"from": 1, "buy": 3.1753, "sell": 3.3382}
    assert cur["JPY"]["per"] == 100 and cur["USD"]["rep"] == 3.257
    assert o["updated_at"] == "2026-12-01" and o["base"] == "ILS"
    assert israel.validate(o) == []


def test_israel_text_fallback():
    import israel
    o = israel.parse(pathlib.Path("/tmp/il_text.html").read_text("utf-8")) if pathlib.Path("/tmp/il_text.html").exists() else None
    if o:
        assert o["currencies"]["CAD"]["tiers"][0] == {"from": 1, "buy": 2.1855, "sell": 2.3821}


def test_canada_rows_and_date():
    import canada
    rows = [["", "USD", "USA CASH", "DOLLARS", "1.4112", "1.4428"], ["", "SCP", "SCOTLAND", "POUNDS", "1.7", "1.9"],
            ["", "ILS", "ISRAEL", "NEW SHEQEL", "0.4209", "0.4715"], ["", "BAD", "x", "y", "n/a", "1"]]
    cur = canada.rows_to_currencies(rows, scrape.ISO_ACTIVE)
    assert set(cur) == {"USD", "ILS"} and cur["ILS"]["tiers"][0] == {"from": 1, "buy": 0.4209, "sell": 0.4715}
    assert canada.parse_updated("Last updated: Dec 1, 2026, 8:38:17 AM PST")[1] == "2026-12-01T08:38:00-08:00"
    assert canada.parse_updated("Last updated: Jul 4, 2026, 12:05:00 PM PDT")[1] == "2026-07-04T12:05:00-07:00"
    assert canada.parse_updated("Last updated: Dec 1, 2026, 8:38:17 a.m. PST")[1] == "2026-12-01T08:38:00-08:00"
    assert canada.parse_updated("Last updated: Dec 1, 2026, 4:38:17 PM UTC")[1] == "2026-12-01T16:38:00+00:00"


if __name__ == "__main__":
    test_parse_sample(); test_year_rollover()
    test_market_median_and_outlier(); test_israel_table_with_colspan(); test_israel_text_fallback(); test_canada_rows_and_date()
    print("OK")
