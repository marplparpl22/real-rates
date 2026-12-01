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


def test_reference_merge():
    cbr = {"date": "x", "rub_per_unit": {"USD": 80.0, "EUR": 92.0, "AMD": 0.2, "XDR": 110.0}}
    fr = {"date": "d1", "per_usd": {"USD": 1.0, "ILS": 3.25, "RUB": 79.0, "OMR": 0.3845}}
    fw = {"date": "d2", "per_usd": {"USD": 1.0, "ILS": 9.99, "GYD": 209.0}}
    r = scrape.build_reference(cbr, [("центробанки", fr), ("рынок", fw), ("ЕЦБ", None)])
    assert r["per_usd"]["ILS"] == 3.25 and r["source"]["ILS"] == "центробанки"   # приоритет первого
    assert r["per_usd"]["GYD"] == 209.0 and r["source"]["GYD"] == "рынок"        # дополнение
    assert r["per_usd"]["RUB"] == 80.0 and r["source"]["RUB"] == "ЦБ РФ"         # рубль — по ЦБ РФ
    assert abs(r["per_usd"]["AMD"] - 400.0) < 1e-6 and r["source"]["AMD"] == "ЦБ РФ"
    assert "XDR" not in r["per_usd"]                                              # не валюта ISO


if __name__ == "__main__":
    test_parse_sample(); test_year_rollover(); test_reference_merge()
    print("OK")
