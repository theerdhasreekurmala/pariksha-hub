import { createHmac, randomInt, randomUUID } from 'node:crypto';
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import { runHub } from './hub.ts';
import { HttpError, jsonObject } from './http.ts';

type PaymentOrder = { id: string; amount: number; status: 'pending' | 'paid' };
type PaymentFaults = { timeout: boolean; duplicateCallback: boolean; lateCallbackMs: number };
type Receipt = { id: string; status: 'delivered' };
type SimulatorOptions = {
  examUrl?: string;
  paymentCallbackUrl?: string;
  paymentSecret?: string;
  whatsappReceiptUrl?: string;
  monotonicNow?: () => number;
  dropSms?: () => boolean;
  scheduleWhatsappReceipt?: (delayMs: number, deliver: () => void) => void;
};

const defaultPaymentFaults: PaymentFaults = { timeout: false, duplicateCallback: false, lateCallbackMs: 0 };

function orderId(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('fee-') || !value.slice(4).trim()) {
    throw new HttpError(400, 'INVALID_REQUEST', 'Order ID must be fee-<applicationId>');
  }
  return value;
}

function booleanField(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new HttpError(400, 'INVALID_REQUEST', `${name} must be a boolean`);
  }
  return value;
}

function delayField(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new HttpError(400, 'INVALID_REQUEST', `${name} must be an integer from 0 to 2147483647`);
  }
  return value;
}

function checkMessage(body: unknown) {
  const { to, message } = jsonObject(body);
  if (typeof to !== 'string' || !to.trim() || typeof message !== 'string' || !message.trim()) {
    throw new HttpError(400, 'INVALID_REQUEST', 'to and message must be nonempty strings');
  }
}

async function postWebhook(
  url: string,
  body: string,
  correlationId: string,
  signature?: string,
) {
  const headers = new Headers({ 'content-type': 'application/json', 'x-correlation-id': correlationId });
  if (signature) headers.set('x-payment-signature', signature);
  try {
    const response = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(5_000) });
    await response.body?.cancel();
    if (!response.ok) console.error(`Simulator webhook returned HTTP ${response.status}`, { correlationId });
  } catch {
    console.error('Simulator webhook request failed', { correlationId });
  }
}

export function createSimulator(options: SimulatorOptions = {}) {
  const examUrl = options.examUrl ?? process.env.EXAM_URL ?? 'http://exam-api:3000';
  const paymentCallbackUrl = options.paymentCallbackUrl ?? process.env.PAYMENT_CALLBACK_URL ??
    'http://admissions-api:3000/payments/callback';
  const paymentSecret = options.paymentSecret ?? process.env.PAYMENT_SECRET;
  const whatsappReceiptUrl = options.whatsappReceiptUrl ?? process.env.WHATSAPP_RECEIPT_URL;
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const dropSms = options.dropSms ?? (() => randomInt(100) < 2);
  const scheduleWhatsappReceipt = options.scheduleWhatsappReceipt ?? ((delayMs, deliver) => {
    setTimeout(deliver, delayMs).unref();
  });

  const orders = new Map<string, PaymentOrder>();
  const paymentFaults = new Map<string, PaymentFaults>();
  const smsReceipts = new Map<string, Receipt>();
  const whatsappReceipts = new Map<string, Receipt>();
  let smsAcceptedAt: number[] = [];
  let lateReceiptMs = 0;
  let departmentDown = false;

  const app = express();
  app.use((req, res, next) => {
    res.set('x-correlation-id', req.get('x-correlation-id') || randomUUID());
    next();
  });
  app.use(express.json({ limit: '8mb' }));
  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'simulators' });
  });

  app.put('/__faults/orders/:id', (req, res) => {
    const id = orderId(req.params.id);
    const body = jsonObject(req.body);
    const previous = paymentFaults.get(id) ?? defaultPaymentFaults;
    const updated = {
      timeout: body.timeout === undefined ? previous.timeout : booleanField(body.timeout, 'timeout'),
      duplicateCallback: body.duplicateCallback === undefined ? previous.duplicateCallback :
        booleanField(body.duplicateCallback, 'duplicateCallback'),
      lateCallbackMs: body.lateCallbackMs === undefined ? previous.lateCallbackMs :
        delayField(body.lateCallbackMs, 'lateCallbackMs'),
    };
    paymentFaults.set(id, updated);
    res.json(updated);
  });

  app.post('/orders', (req, res) => {
    const body = jsonObject(req.body);
    const id = orderId(body.id);
    const amount = body.amount;
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) {
      throw new HttpError(400, 'INVALID_REQUEST', 'amount must be a positive integer in minor currency units');
    }

    const existing = orders.get(id);
    if (existing && existing.amount !== amount) {
      throw new HttpError(409, 'ORDER_CONFLICT', 'An order with this ID has a different amount');
    }

    const faults = paymentFaults.get(id) ?? defaultPaymentFaults;
    const order: PaymentOrder = existing ?? { id, amount, status: 'pending' };
    if (!existing) {
      if (!paymentSecret) throw new HttpError(503, 'PAYMENT_NOT_CONFIGURED', 'PAYMENT_SECRET is required');
      orders.set(id, order);

      const correlationId = String(res.get('x-correlation-id'));
      const callbackBody = JSON.stringify({ orderId: id, status: 'paid', amount });
      const signature = createHmac('sha256', paymentSecret).update(callbackBody).digest('hex');
      setImmediate(() => {
        order.status = 'paid';
        setTimeout(async () => {
          await postWebhook(paymentCallbackUrl, callbackBody, correlationId, signature);
          if (faults.duplicateCallback) await postWebhook(paymentCallbackUrl, callbackBody, correlationId, signature);
        }, faults.lateCallbackMs).unref();
      });
    }

    if (faults.timeout) throw new HttpError(504, 'PAYMENT_TIMEOUT', 'Simulated order request timeout');
    res.status(existing ? 200 : 201).json(order);
  });

  app.get('/orders/:id', (req, res) => {
    const order = orders.get(orderId(req.params.id));
    if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'Order not found');
    res.json(order);
  });

  app.post('/__hub/run', async (req, res) => {
    const status = await runHub(req.body, examUrl, String(res.get('x-correlation-id')), req.get('authorization'));
    res.json(status);
  });

  app.post('/sms/send', (req, res) => {
    checkMessage(req.body);
    const now = monotonicNow();
    smsAcceptedAt = smsAcceptedAt.filter((acceptedAt) => now - acceptedAt < 1_000);
    if (smsAcceptedAt.length >= 100) {
      res.set('Retry-After', '1');
      throw new HttpError(429, 'SMS_RATE_LIMITED', 'SMS limit is 100 sends per second');
    }

    smsAcceptedAt.push(now);
    const id = randomUUID();
    if (!dropSms()) smsReceipts.set(id, { id, status: 'delivered' });
    res.status(202).json({ id, status: 'accepted' });
  });

  app.put('/__faults/whatsapp', (req, res) => {
    lateReceiptMs = delayField(jsonObject(req.body).lateReceiptMs, 'lateReceiptMs');
    res.json({ lateReceiptMs });
  });

  app.post('/whatsapp/send', (req, res) => {
    checkMessage(req.body);
    const id = randomUUID();
    const correlationId = String(res.get('x-correlation-id'));
    scheduleWhatsappReceipt(lateReceiptMs, () => {
      const receipt: Receipt = { id, status: 'delivered' };
      whatsappReceipts.set(id, receipt);
      if (whatsappReceiptUrl) void postWebhook(whatsappReceiptUrl, JSON.stringify(receipt), correlationId);
    });
    res.status(202).json({ id, status: 'accepted' });
  });

  for (const [channel, receipts] of [['sms', smsReceipts], ['whatsapp', whatsappReceipts]] as const) {
    app.get(`/${channel}/receipts/:id`, (req, res) => {
      const receipt = receipts.get(req.params.id);
      if (!receipt) throw new HttpError(404, 'RECEIPT_NOT_FOUND', 'Receipt not found');
      res.json(receipt);
    });
  }

  app.put('/__faults/department', (req, res) => {
    departmentDown = booleanField(jsonObject(req.body).down, 'down');
    res.json({ down: departmentDown });
  });

  app.post('/department/results', (req, res) => {
    jsonObject(req.body);
    if (departmentDown) throw new HttpError(503, 'DEPARTMENT_DOWN', 'Department is unavailable');
    res.status(202).json({ status: 'accepted' });
  });

  app.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'Route not found')));
  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    const correlationId = res.get('x-correlation-id');
    if (err instanceof HttpError) {
      res.status(err.status).json({ code: err.code, message: err.message, correlationId });
      return;
    }
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
      const status = err.type === 'entity.parse.failed' ? 400 : 413;
      const message = status === 400 ? 'Malformed JSON' : 'JSON body is too large';
      res.status(status).json({ code: 'INVALID_REQUEST', message, correlationId });
      return;
    }
    console.error('Simulator request failed', { correlationId, error: err });
    res.status(500).json({ code: 'INTERNAL_ERROR', message: 'Internal server error', correlationId });
  };
  app.use(errorHandler);
  return app;
}
