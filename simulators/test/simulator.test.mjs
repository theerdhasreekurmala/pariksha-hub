import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSimulator } from '../src/app.ts';

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function readBytes(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function call(base, method, path, body, headers) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function waitFor(predicate, message) {
  const deadline = performance.now() + 5_000;
  while (!predicate() && performance.now() < deadline) await sleep(10);
  assert.ok(predicate(), message);
}

test('health, invalid JSON and correlation IDs', async (t) => {
  const base = await serve(t, createSimulator());
  const health = await call(base, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { ok: true, service: 'simulators' });
  assert.match(health.headers.get('x-correlation-id'), /^[\da-f-]{36}$/i);

  const malformed = await fetch(`${base}/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-correlation-id': 'malformed-test' },
    body: '{',
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), {
    code: 'INVALID_REQUEST', message: 'Malformed JSON', correlationId: 'malformed-test',
  });
  assert.equal((await call(base, 'POST', '/orders', { id: 'bad', amount: 1 })).status, 400);
  assert.equal((await call(base, 'PUT', '/__faults/orders/fee-test', { timeout: 'yes' })).status, 400);
  assert.equal((await call(base, 'POST', '/__hub/run', { sheets: 1, seed: 42, breakAfter: -1 })).status, 400);
  assert.equal((await call(base, 'PUT', '/__faults/whatsapp', { lateReceiptMs: 2 ** 31 })).status, 400);
  assert.equal((await call(base, 'POST', '/sms/send', { to: '123' })).status, 400);
  assert.equal((await call(base, 'GET', '/missing')).status, 404);
});

test('payment order creation, timeout, idempotency, HMAC and late duplicate callbacks', async (t) => {
  const callbacks = [];
  const callbackUrl = await serve(t, async (req, res) => {
    callbacks.push({
      method: req.method,
      path: req.url,
      headers: req.headers,
      bytes: await readBytes(req),
      at: performance.now(),
    });
    res.writeHead(204).end();
  });
  const paymentSecret = 'test-fixture';
  const base = await serve(t, createSimulator({ paymentSecret, paymentCallbackUrl: `${callbackUrl}/payments/callback` }));
  const order = { id: 'fee-app-1', amount: 12_000 };
  const lateCallbackMs = 200;
  const faultPath = `/__faults/orders/${order.id}`;
  assert.equal((await call(base, 'GET', `/orders/${order.id}`)).status, 404);
  assert.equal((await call(base, 'PUT', faultPath, { timeout: true, duplicateCallback: true, lateCallbackMs })).status, 200);

  const createdAt = performance.now();
  const timedOut = await call(base, 'POST', '/orders', order, { 'x-correlation-id': 'payment-test' });
  assert.equal(timedOut.status, 504);
  assert.equal(timedOut.body.code, 'PAYMENT_TIMEOUT');
  const queried = await call(base, 'GET', `/orders/${order.id}`);
  assert.equal(queried.status, 200);
  assert.deepEqual(queried.body, { ...order, status: 'paid' });

  const cleared = await call(base, 'PUT', faultPath, { timeout: false });
  assert.deepEqual(cleared.body, { timeout: false, duplicateCallback: true, lateCallbackMs });
  const retried = await call(base, 'POST', '/orders', order);
  assert.equal(retried.status, 200);
  assert.deepEqual(retried.body, queried.body);
  assert.equal((await call(base, 'POST', '/orders', { ...order, amount: 12_001 })).status, 409);

  await waitFor(() => callbacks.length >= 2, 'Expected two payment callbacks');
  await sleep(lateCallbackMs + 20);
  assert.equal(callbacks.length, 2);
  assert.ok(callbacks[0].at >= createdAt + lateCallbackMs - 5);
  for (const callback of callbacks) {
    assert.equal(callback.method, 'POST');
    assert.equal(callback.path, '/payments/callback');
    assert.equal(callback.headers['x-correlation-id'], 'payment-test');
    assert.equal(callback.headers['x-payment-signature'], createHmac('sha256', paymentSecret).update(callback.bytes).digest('hex'));
    assert.deepEqual(JSON.parse(callback.bytes), { orderId: order.id, status: 'paid', amount: order.amount });
  }
  assert.deepEqual(callbacks[0].bytes, callbacks[1].bytes);

  const normal = await call(base, 'POST', '/orders', { id: 'fee-app-2', amount: 100 });
  assert.equal(normal.status, 201);
  assert.equal(normal.body.status, 'pending');
  await waitFor(() => callbacks.length >= 3, 'Expected one normal payment callback');
});

test('scan hub emits repeatable manifests, interrupts and resumes, and repeats an identical upload', async (t) => {
  const manifests = [];
  const uploads = [];
  const examRequests = [];
  const batches = new Map();
  const examUrl = await serve(t, async (req, res) => {
    const bytes = await readBytes(req);
    examRequests.push(req.headers);
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url === '/hub/batches') {
      const manifest = JSON.parse(bytes);
      manifests.push(manifest);
      if (!batches.has(manifest.batchId)) {
        batches.set(manifest.batchId, { sheets: manifest.sheets, received: new Set() });
      }
      res.end('{}');
      return;
    }
    const match = /^\/hub\/batches\/([^/]+)(?:\/sheets\/(\d+))?$/.exec(req.url);
    const batch = match && batches.get(match[1]);
    if (!batch) {
      res.writeHead(404).end('{}');
      return;
    }
    if (req.method === 'GET') {
      const sheetNos = batch.sheets.map(({ sheetNo }) => sheetNo);
      res.end(JSON.stringify({
        received: sheetNos.filter((no) => batch.received.has(no)),
        missing: sheetNos.filter((no) => !batch.received.has(no)),
      }));
      return;
    }
    const sheetNo = Number(match[2]);
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (hash !== batch.sheets.find((sheet) => sheet.sheetNo === sheetNo)?.sha256) {
      res.writeHead(400).end('{}');
      return;
    }
    uploads.push({ batchId: match[1], sheetNo, bytes, type: req.headers['content-type'] });
    batch.received.add(sheetNo);
    res.end('{}');
  });
  const base = await serve(t, createSimulator({ examUrl: `${examUrl}/` }));
  const headers = { authorization: 'Bearer hub-test', 'x-correlation-id': 'hub-test' };
  const spec = { sheets: 3, seed: 42 };
  const started = await call(base, 'POST', '/__hub/run', { ...spec, breakAfter: 0 }, headers);
  assert.equal(started.status, 200);
  assert.deepEqual(started.body.missing, [1, 2, 3]);
  assert.equal(uploads.length, 0);

  const interrupted = await call(base, 'POST', '/__hub/run', { ...spec, breakAfter: 1, duplicate: true }, headers);
  assert.equal(interrupted.status, 200);
  assert.deepEqual(interrupted.body, { batchId: started.body.batchId, received: [1], missing: [2, 3] });
  assert.deepEqual(uploads.map(({ sheetNo }) => sheetNo), [1, 1]);
  assert.deepEqual(uploads[0].bytes, uploads[1].bytes);

  const resumed = await call(base, 'POST', '/__hub/run', spec, headers);
  assert.equal(resumed.status, 200);
  assert.deepEqual(resumed.body, { batchId: started.body.batchId, received: [1, 2, 3], missing: [] });
  assert.deepEqual(uploads.map(({ sheetNo }) => sheetNo), [1, 1, 2, 3]);
  assert.deepEqual(manifests, Array(3).fill(manifests[0]));
  for (const { bytes, sheetNo, type } of uploads) {
    const sheet = JSON.parse(bytes);
    assert.equal(type, 'application/octet-stream');
    assert.match(sheet.candidateId, /^[0-9a-f-]{36}$/);
    assert.equal(sheet.shift, `S${sheetNo}`);
    assert.match(sheet.answers, /^[ABCD-]{150}$/);
  }

  const roster = [{ candidateId: 'roster-candidate', shift: 'S3' }];
  const rosterRun = await call(base, 'POST', '/__hub/run', { sheets: roster, seed: 42 }, headers);
  assert.equal(rosterRun.status, 200);
  assert.notEqual(rosterRun.body.batchId, resumed.body.batchId);
  const supplied = JSON.parse(uploads.at(-1).bytes);
  assert.equal(supplied.candidateId, roster[0].candidateId);
  assert.equal(supplied.shift, roster[0].shift);
  assert.ok(examRequests.every((request) =>
    request.authorization === headers.authorization && request['x-correlation-id'] === headers['x-correlation-id'],
  ));
});

test('scan hub surfaces an exam failure as a JSON 502', async (t) => {
  const examUrl = await serve(t, (_req, res) => res.writeHead(503).end());
  const base = await serve(t, createSimulator({ examUrl }));
  const response = await call(base, 'POST', '/__hub/run', { sheets: 2, seed: 42 });
  assert.equal(response.status, 502);
  assert.equal(response.body.code, 'EXAM_REQUEST_FAILED');
});

test('SMS accepts silently dropped messages and rejects the 101st send in a rolling second', async (t) => {
  let now = 0;
  let draw = 0;
  const base = await serve(t, createSimulator({ monotonicNow: () => now, dropSms: () => draw++ === 0 }));
  const message = { to: '+1000', message: 'Results are available' };
  const send = () => call(base, 'POST', '/sms/send', message);
  const dropped = await send();
  assert.equal(dropped.status, 202);
  assert.equal(dropped.body.status, 'accepted');
  const delivered = await send();
  assert.equal(delivered.status, 202);
  assert.equal(delivered.body.status, 'accepted');
  assert.equal((await call(base, 'GET', `/sms/receipts/${dropped.body.id}`)).status, 404);
  assert.deepEqual((await call(base, 'GET', `/sms/receipts/${delivered.body.id}`)).body, {
    id: delivered.body.id, status: 'delivered',
  });

  now = 999;
  for (let batch = 0; batch < 7; batch += 1) {
    const responses = await Promise.all(Array.from({ length: 14 }, send));
    for (const response of responses) assert.equal(response.status, 202);
  }
  const limited = await send();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '1');
  now = 1_000;
  assert.equal((await send()).status, 202);
  assert.equal((await send()).status, 202);
  assert.equal((await send()).status, 429);
});

test('WhatsApp exposes and posts its receipt after the configured delay', async (t) => {
  const webhooks = [];
  const webhookUrl = await serve(t, async (req, res) => {
    webhooks.push(JSON.parse(await readBytes(req)));
    res.writeHead(204).end();
  });
  const scheduled = [];
  const base = await serve(t, createSimulator({
    whatsappReceiptUrl: webhookUrl,
    scheduleWhatsappReceipt: (delayMs, deliver) => scheduled.push({ delayMs, deliver }),
  }));
  const lateReceiptMs = 200;
  assert.equal((await call(base, 'PUT', '/__faults/whatsapp', { lateReceiptMs })).status, 200);
  const sent = await call(base, 'POST', '/whatsapp/send', { to: '+1000', message: 'Hello' });
  assert.equal(sent.status, 202);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delayMs, lateReceiptMs);
  const receiptPath = `/whatsapp/receipts/${sent.body.id}`;
  assert.equal((await call(base, 'GET', receiptPath)).status, 404);
  assert.equal(webhooks.length, 0);
  scheduled[0].deliver();
  await waitFor(() => webhooks.length === 1, 'Expected a WhatsApp receipt webhook');
  assert.deepEqual(webhooks[0], { id: sent.body.id, status: 'delivered' });
  assert.deepEqual((await call(base, 'GET', receiptPath)).body, webhooks[0]);
});

test('department submissions fail during an outage and recover when it is cleared', async (t) => {
  const base = await serve(t, createSimulator());
  const push = () => call(base, 'POST', '/department/results', { revision: 1 });
  assert.equal((await push()).status, 202);
  assert.equal((await call(base, 'PUT', '/__faults/department', { down: true })).status, 200);
  const down = await push();
  assert.equal(down.status, 503);
  assert.equal(down.body.code, 'DEPARTMENT_DOWN');
  assert.equal((await call(base, 'PUT', '/__faults/department', { down: false })).status, 200);
  assert.equal((await push()).status, 202);
});
