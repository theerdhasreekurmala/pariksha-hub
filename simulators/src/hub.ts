import { createHash } from 'node:crypto';
import { HttpError, jsonObject } from './http.ts';

const shifts = ['S1', 'S2', 'S3'] as const;
const answerOptions = 'ABCD-';
const maxSheets = 100_000;

type RosterRow = { candidateId: string; shift: (typeof shifts)[number] };
type BatchStatus = { received: number[]; missing: number[] };

function rosterFor(sheets: unknown, seed: number): RosterRow[] {
  if (typeof sheets === 'number' && Number.isInteger(sheets) && sheets >= 1 && sheets <= maxSheets) {
    return Array.from({ length: sheets }, (_, index) => {
      const hex = createHash('sha256').update(`candidate:${seed}:${index}`).digest('hex');
      const candidateId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      return { candidateId, shift: shifts[index % shifts.length]! };
    });
  }

  if (!Array.isArray(sheets) || sheets.length === 0 || sheets.length > maxSheets) {
    throw new HttpError(400, 'INVALID_REQUEST', `sheets must be a count or roster with 1 to ${maxSheets} entries`);
  }

  const seen = new Set<string>();
  return sheets.map((entry) => {
    const { candidateId, shift } = jsonObject(entry);
    if (typeof candidateId !== 'string' || !candidateId.trim() || seen.has(candidateId)) {
      throw new HttpError(400, 'INVALID_REQUEST', 'Each roster candidateId must be nonempty and unique');
    }
    if (shift !== 'S1' && shift !== 'S2' && shift !== 'S3') {
      throw new HttpError(400, 'INVALID_REQUEST', 'Each roster shift must be S1, S2, or S3');
    }
    seen.add(candidateId);
    return { candidateId, shift };
  });
}

function sheetBody(row: RosterRow, seed: number, sheetNo: number): string {
  let answers = '';
  for (let block = 0; answers.length < 150; block += 1) {
    const bytes = createHash('sha256').update(`answers:${seed}:${sheetNo}:${block}`).digest();
    for (const value of bytes) answers += answerOptions.charAt(value % answerOptions.length);
  }
  return JSON.stringify({ ...row, answers: answers.slice(0, 150) });
}

function numbersInBatch(value: unknown, count: number): value is number[] {
  return Array.isArray(value) && value.every((sheetNo: unknown) =>
    typeof sheetNo === 'number' && Number.isInteger(sheetNo) && sheetNo >= 1 && sheetNo <= count,
  );
}

export async function runHub(
  body: unknown,
  examUrl: string,
  correlationId: string,
  authorization?: string,
): Promise<BatchStatus & { batchId: string }> {
  const { sheets, seed, breakAfter, duplicate } = jsonObject(body);
  if (typeof seed !== 'number' || !Number.isSafeInteger(seed)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'seed must be an integer');
  }
  if (breakAfter !== undefined && (typeof breakAfter !== 'number' || !Number.isSafeInteger(breakAfter) || breakAfter < 0)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'breakAfter must be a nonnegative integer');
  }
  if (duplicate !== undefined && typeof duplicate !== 'boolean') {
    throw new HttpError(400, 'INVALID_REQUEST', 'duplicate must be a boolean');
  }

  const roster = rosterFor(sheets, seed);
  const manifest = roster.map((row, index) => {
    const sheetNo = index + 1;
    const sha256 = createHash('sha256').update(sheetBody(row, seed, sheetNo)).digest('hex');
    return { sheetNo, sha256 };
  });
  const batchId = `sim-${createHash('sha256').update(JSON.stringify(manifest)).digest('hex')}`;
  const batchesUrl = `${examUrl.replace(/\/+$/, '')}/hub/batches`;
  const batchUrl = `${batchesUrl}/${batchId}`;
  const headers = new Headers({ 'x-correlation-id': correlationId });
  if (authorization) headers.set('authorization', authorization);

  async function examRequest(url: string, method: string, content?: { type: string; body: string }) {
    const requestHeaders = new Headers(headers);
    if (content) requestHeaders.set('content-type', content.type);

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: requestHeaders,
        body: content?.body,
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      throw new HttpError(502, 'EXAM_UNAVAILABLE', `Exam request failed during ${method}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(502, 'EXAM_REQUEST_FAILED', `Exam returned ${response.status} during ${method}`);
    }
    return response;
  }

  async function readStatus(): Promise<BatchStatus> {
    const response = await examRequest(batchUrl, 'GET');
    const status = await response.json().catch(() => null) as Partial<BatchStatus> | null;
    if (!numbersInBatch(status?.received, roster.length) || !numbersInBatch(status?.missing, roster.length)) {
      throw new HttpError(502, 'EXAM_INVALID_STATUS', 'Exam returned invalid received or missing sheet numbers');
    }
    return { received: status.received, missing: status.missing };
  }

  const upload = async (sheetNo: number) => {
    const response = await examRequest(`${batchUrl}/sheets/${sheetNo}`, 'PUT', {
      type: 'application/octet-stream',
      body: sheetBody(roster[sheetNo - 1]!, seed, sheetNo),
    });
    await response.body?.cancel();
  };

  const registered = await examRequest(batchesUrl, 'POST', {
    type: 'application/json',
    body: JSON.stringify({ batchId, sheets: manifest }),
  });
  await registered.body?.cancel();

  const status = await readStatus();
  const toUpload = status.missing.slice(0, breakAfter ?? status.missing.length);
  for (const sheetNo of toUpload) await upload(sheetNo);

  const repeat = toUpload[0] ?? status.received[0];
  if (duplicate && repeat !== undefined) await upload(repeat);

  return { batchId, ...await readStatus() };
}
