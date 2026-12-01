// Тесты движка расчёта. Запуск: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../docs/engine.js');

const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'rates.json'), 'utf8'));
// справочные курсы для тестов (в реальном файле их заполняет сборщик)
data.reference = {
  per_usd: { USD: 1, RUB: 78.5, EUR: 0.86, CAD: 1.40, ILS: 3.25, AMD: 386 },
  source: { USD: 'ЕЦБ', RUB: 'ЦБ РФ', EUR: 'ЕЦБ', CAD: 'ЕЦБ', ILS: 'ЕЦБ', AMD: 'ЦБ РФ' }
};
const r2 = (x) => Math.round(x * 100) / 100;

test('RUB→USD по продаже обменника (пример со скриншота)', () => {
  const r = E.convert(data, 9500, 'RUB', 'USD');
  assert.equal(r.kind, 'office');
  assert.equal(r2(r.out), 111.76);                 // 9500 / 85.00
  assert.equal(r.legs[0].side, 'sell');
  assert.equal(r.legs[0].tier.from, 1);
});

test('комиссия 20 ₽ вычитается из рублей', () => {
  assert.equal(r2(E.convert(data, 9500, 'RUB', 'USD', { fee: 20 }).out), 111.53); // 9480/85
  assert.equal(r2(E.convert(data, 100, 'USD', 'RUB', { fee: 20 }).out), 8350);    // 8370-20
});

test('USD→RUB по покупке, ступень по сумме', () => {
  assert.equal(r2(E.convert(data, 999, 'USD', 'RUB').out), r2(999 * 83.70));
  assert.equal(r2(E.convert(data, 1000, 'USD', 'RUB').out), 83750);
});

test('RUB→USD: ступень «от 1000» выбирается по получаемым долларам', () => {
  const r = E.convert(data, 84950, 'RUB', 'USD');  // ровно 1000 $ по 84.95
  assert.equal(r.legs[0].tier.from, 1000);
  assert.equal(r2(r.out), 1000);
  const small = E.convert(data, 84900, 'RUB', 'USD'); // < 1000 $ даже по 84.95 → курс 85.00
  assert.equal(small.legs[0].tier.from, 1);
});

test('кросс через рубли совпадает с кросс-курсом сайта EUR/USD 1.0853', () => {
  const r = E.convert(data, 1000, 'EUR', 'USD');
  assert.equal(r.kind, 'office');
  assert.equal(Math.round(E.unitRate(E.convert(data, 1, 'EUR', 'USD')) * 1e4) / 1e4, 1.0853);
});

test('валюта «за 100» (AMD) учитывает номинал', () => {
  assert.equal(r2(E.convert(data, 10000, 'AMD', 'RUB').out), 2400); // 10000 * 24/100
});

test('ILS нет в обменнике → справочный курс с пометкой', () => {
  const r = E.convert(data, 9500, 'CAD', 'ILS', { fee: 20 });
  assert.equal(r.kind, 'reference');
  assert.equal(r.fee, 0);
  assert.equal(r2(r.out), r2(9500 / 1.40 * 3.25));
});

test('потеря относительно ЦБ', () => {
  const r = E.convert(data, 85, 'RUB', 'USD');
  assert.ok(Math.abs(r.lossPct - (1 - 1 / (85 / 78.5)) * 100) < 1e-9);
});

test('обратная задача: сколько рублей нужно на 1000 $', () => {
  const r = E.convertInverse(data, 1000, 'RUB', 'USD', { fee: 20 });
  assert.equal(r.give, 84970);          // 1000 * 84.95 + 20
  assert.ok(r.out >= 1000);
  const r2_ = E.convertInverse(data, 100, 'RUB', 'USD', { fee: 20 });
  assert.equal(r2_.give, 8520);         // 100 * 85.00 + 20
});

test('нулевая сумма и одинаковые валюты', () => {
  assert.equal(E.convert(data, 0, 'RUB', 'USD', { fee: 20 }).out, 0);
  assert.equal(E.convert(data, 5, 'USD', 'USD').out, 5);
});
