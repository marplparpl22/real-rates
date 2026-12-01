// Тесты движка расчёта. Запуск: node --test tests/engine.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../docs/engine.js');

const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'rates-2026-12-01.json') /* фиксированный снимок, не живые курсы */, 'utf8'));
// официальные курсы для тестов (в реальном файле их заполняет сборщик)
data.reference = {
  per_usd: { USD: 1, RUB: 78.5, EUR: 0.86, CAD: 1.40, ILS: 3.25, AMD: 386, OMR: 0.3845, EGP: 47.5 },
  source: { USD: 'ц', RUB: 'ЦБ РФ', EUR: 'ц', CAD: 'ц', ILS: 'ц', AMD: 'ц', OMR: 'ц', EGP: 'ц' }
};
const r2 = (x) => Math.round(x * 100) / 100;
const C = (amt, f, t, mode, cfg) => E.compute(data, amt, f, t, mode, cfg);

// ---------------- Рынок
test('Рынок: любая пара через USD-базу', () => {
  const r = C(100, 'OMR', 'EGP', 'market');
  assert.equal(r.kind, 'market');
  assert.equal(r2(r.out), r2(100 / 0.3845 * 47.5));
});
test('Рынок: нет валюты в справочнике → none', () => {
  assert.equal(C(100, 'USD', 'GYD', 'market').kind, 'none');
});

// ---------------- Обменник: Лиговка
test('Лиговка: RUB→USD по продаже (9500 ₽ → 111.76 $)', () => {
  const r = C(9500, 'RUB', 'USD', 'office');
  assert.equal(r.kind, 'office');
  assert.equal(r2(r.out), 111.76);
  assert.equal(r.legs[0].side, 'sell');
});
test('Лиговка: комиссия 20 ₽', () => {
  assert.equal(r2(C(9500, 'RUB', 'USD', 'office', { officeFee: true }).out), 111.53);
  assert.equal(r2(C(100, 'USD', 'RUB', 'office', { officeFee: true }).out), 8350);
});
test('Лиговка: ступени и номинал', () => {
  assert.equal(r2(C(1000, 'USD', 'RUB', 'office').out), 83750);
  assert.equal(C(84950, 'RUB', 'USD', 'office').legs[0].tier.from, 1000);
  assert.equal(C(84900, 'RUB', 'USD', 'office').legs[0].tier.from, 1);
  assert.equal(r2(C(10000, 'AMD', 'RUB', 'office').out), 2400);
});
test('Обменник: пара без рубля НЕ считается через Лиговку', () => {
  const r = C(1000, 'EUR', 'USD', 'office');
  assert.equal(r.kind, 'fallback');                 // нет курса с табло → официальный с пометкой
  assert.equal(r2(r.out), r2(1000 / 0.86));
});
test('Обменник: курс с табло для пары без обменника', () => {
  const cfg = { manual: { 'USD>OMR': { r: 0.37, date: '2026-12-01' } } };
  const r = C(500, 'USD', 'OMR', 'office', cfg);
  assert.equal(r.kind, 'manual');
  assert.equal(r2(r.out), 185);
  assert.equal(C(500, 'OMR', 'USD', 'office', cfg).kind, 'fallback'); // обратное направление — отдельный курс
});
test('Израиль: USD→ILS по покупке банка, ILS→USD по продаже', () => {
  const r = C(100, 'USD', 'ILS', 'office');
  assert.equal(r.kind, 'office'); assert.equal(r.office.id, 'il-mizrahi');
  assert.equal(r2(r.out), 317.53);
  assert.equal(r2(C(3338.2, 'ILS', 'USD', 'office').out), 1000);
  assert.ok(Math.abs(r.lossPct - (1 - 3.1753 / 3.25) * 100) < 1e-9);
});
test('Обменник выбирается по местной валюте: RUB → Лиговка, ILS → Израиль', () => {
  assert.equal(C(100, 'USD', 'RUB', 'office').office.id, 'ligovka');
  assert.equal(C(100, 'EUR', 'ILS', 'office').office.id, 'il-mizrahi');
  assert.equal(C(100, 'EUR', 'USD', 'office').kind, 'fallback');     // ни RUB, ни ILS, ни CAD
});
test('Два подходящих обменника (CAD↔ILS): по умолчанию первый, можно переключить', () => {
  const r = C(100, 'CAD', 'ILS', 'office');
  assert.equal(r.office.id, 'il-mizrahi');
  assert.deepEqual(r.alternatives.map(a => a.office.id), ['ca-test']);
  assert.equal(Math.round(r.alternatives[0].out * 100) / 100, Math.round(100 / 0.47 * 100) / 100);
  const r2_ = C(100, 'CAD', 'ILS', 'office', { officePick: { 'CAD-ILS': 'ca-test' } });
  assert.equal(r2_.office.id, 'ca-test');
  assert.equal(Math.round(r2_.out * 100) / 100, Math.round(100 / 0.47 * 100) / 100);
});

// ---------------- Карта
test('Карта: официальный + 2.5%', () => {
  const r = C(1000, 'CAD', 'USD', 'card', { fxPct: 2.5 });
  assert.equal(r.kind, 'card');
  assert.equal(r2(r.out), r2(1000 / 1.40 / 1.025));
  assert.ok(Math.abs(r.lossPct - (1 - 1 / 1.025) * 100) < 1e-9);
});
test('Карта: сколько спишут за покупку 100 USD', () => {
  const r = E.computeInverse(data, 100, 'CAD', 'USD', 'card', { fxPct: 2.5 });
  assert.equal(r.give, r2(Math.ceil(100 * 1.40 * 1.025 * 100) / 100)); // 143.50
});

// ---------------- Банкомат
test('Банкомат: комиссии банка и владельца', () => {
  const cfg = { fxPct: 2.5, atmBankFee: 5, atmOwnerFee: 3 };
  const r = C(300, 'CAD', 'USD', 'atm', cfg);
  assert.equal(r.kind, 'atm');
  assert.equal(r2(r.out), r2((300 - 5) / 1.40 / 1.025 - 3));
  const inv = E.computeInverse(data, 200, 'CAD', 'USD', 'atm', cfg); // снять 200 $
  assert.ok(inv.out >= 200 && inv.out < 200.02);
});
test('Банкомат: сумма меньше комиссии → 0', () => {
  assert.equal(C(4, 'CAD', 'USD', 'atm', { atmBankFee: 5 }).out, 0);
});

// ---------------- общее
test('обратная задача в Лиговке: 1000 $ = 84 970 ₽ с комиссией', () => {
  assert.equal(E.computeInverse(data, 1000, 'RUB', 'USD', 'office', { officeFee: true }).give, 84970);
});
test('одинаковые валюты и ноль', () => {
  assert.equal(C(5, 'USD', 'USD', 'card').out, 5);
  assert.equal(C(0, 'RUB', 'USD', 'office', { officeFee: true }).out, 0);
});
test('курс за единицу по режимам', () => {
  assert.equal(Math.round(E.unitRate(data, C(1, 'RUB', 'USD', 'office')) * 1e6) / 1e6, Math.round(1 / 85 * 1e6) / 1e6);
  assert.equal(r2(E.unitRate(data, C(1, 'CAD', 'USD', 'card', { fxPct: 2.5 })) * 1000), r2(1 / 1.40 / 1.025 * 1000));
});
