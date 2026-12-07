import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDatabase, initDatabase } from '../server/db.js';
import { createApp } from '../server/index.js';

async function withTestServer(run) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'simple-retail-test-'));
  const dbPath = path.join(tmpDir, 'test-retail.db');
  const testDb = createDatabase(dbPath);
  initDatabase(testDb);
  const app = createApp(testDb);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await run({ baseUrl, testDb, dbPath });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    try { testDb.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function seedProduct(baseUrl, overrides = {}) {
  const res = await fetch(`${baseUrl}/api/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Подоконник ПВХ 300мм',
      cost_price: 400,
      retail_price: 750,
      stock: 10,
      ...overrides,
    }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  return data.id;
}

test('данные сохраняются после повторного вызова initDatabase (перезапуска)', async () => {
  await withTestServer(async ({ baseUrl, testDb, dbPath }) => {
    const productId = await seedProduct(baseUrl, { stock: 12 });

    const saleRes = await fetch(`${baseUrl}/api/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ product_id: productId, quantity: 2 }],
        payment_method: 'CASH',
        cash_received: 2000,
      }),
    });
    assert.equal(saleRes.status, 200);

    // Имитация перезапуска сервера и повторной инициализации БД
    testDb.close();
    const reopenedDb = createDatabase(dbPath);
    initDatabase(reopenedDb);

    const prod = reopenedDb.prepare('SELECT stock FROM products WHERE id = ?').get(productId);
    const salesCount = reopenedDb.prepare('SELECT COUNT(*) AS cnt FROM sales').get();
    assert.equal(prod.stock, 10);
    assert.equal(salesCount.cnt, 1);
    reopenedDb.close();
  });
});

test('продажа с отрицательным или нулевым количеством отклоняется с 400', async () => {
  await withTestServer(async ({ baseUrl, testDb }) => {
    const productId = await seedProduct(baseUrl, { stock: 5 });

    for (const badQty of [-3, 0]) {
      const res = await fetch(`${baseUrl}/api/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ product_id: productId, quantity: badQty }],
          payment_method: 'CARD',
        }),
      });
      assert.equal(res.status, 400);
    }

    const prod = testDb.prepare('SELECT stock FROM products WHERE id = ?').get(productId);
    assert.equal(prod.stock, 5);
  });
});

test('продажа сверх остатка (включая суммарно по дублям в чеке) отклоняется', async () => {
  await withTestServer(async ({ baseUrl, testDb }) => {
    const productId = await seedProduct(baseUrl, { stock: 4 });

    const res = await fetch(`${baseUrl}/api/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          { product_id: productId, quantity: 3 },
          { product_id: productId, quantity: 2 },
        ],
        payment_method: 'CASH',
        cash_received: 5000,
      }),
    });
    assert.equal(res.status, 400);

    const prod = testDb.prepare('SELECT stock FROM products WHERE id = ?').get(productId);
    const salesCount = testDb.prepare('SELECT COUNT(*) AS cnt FROM sales').get();
    assert.equal(prod.stock, 4);
    assert.equal(salesCount.cnt, 0);
  });
});

test('сервер игнорирует подмену цены и себестоимости с клиента', async () => {
  await withTestServer(async ({ baseUrl, testDb }) => {
    const productId = await seedProduct(baseUrl, {
      cost_price: 500,
      retail_price: 1000,
      stock: 10,
    });

    const res = await fetch(`${baseUrl}/api/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          {
            product_id: productId,
            quantity: 2,
            unit_price: 1,
            cost_price: 0,
          },
        ],
        payment_method: 'CARD',
      }),
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.final_amount, 2000);

    const sale = testDb.prepare('SELECT total_amount, total_cost, profit FROM sales WHERE id = ?').get(payload.sale_id);
    assert.equal(sale.total_amount, 2000);
    assert.equal(sale.total_cost, 1000);
    assert.equal(sale.profit, 1000);
  });
});

test('скидка больше суммы заказа или отрицательная отклоняется с 400', async () => {
  await withTestServer(async ({ baseUrl }) => {
    const productId = await seedProduct(baseUrl, { retail_price: 500, stock: 5 });

    for (const badDiscount of [-10, 600]) {
      const res = await fetch(`${baseUrl}/api/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ product_id: productId, quantity: 1 }],
          payment_method: 'CASH',
          discount_amount: badDiscount,
        }),
      });
      assert.equal(res.status, 400);
    }
  });
});

test('/api/admin/clean-reset без ALLOW_DEMO_RESET=true возвращает 403 и не удаляет данные', async () => {
  delete process.env.ALLOW_DEMO_RESET;
  await withTestServer(async ({ baseUrl, testDb }) => {
    await seedProduct(baseUrl, { stock: 7 });

    const res = await fetch(`${baseUrl}/api/admin/clean-reset`, { method: 'POST' });
    assert.equal(res.status, 403);

    const count = testDb.prepare('SELECT COUNT(*) AS cnt FROM products').get();
    assert.equal(count.cnt, 1);
  });
});
