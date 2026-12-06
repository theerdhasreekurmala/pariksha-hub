# ParikshaHub simulators

One Express process listens on port 3000. Use `npm run start -w @ph/simulators` after the workspace install. To run this package by itself, use Node 22.6 or later and run the following from the repository root.

```sh
npm install --prefix simulators --workspaces=false --no-package-lock
npm --prefix simulators start
npm --prefix simulators test
```

`GET /health` returns `{"ok":true,"service":"simulators"}`. Fault settings, orders, and delivery receipts reset on restart. Requests and upstream calls carry an `x-correlation-id`. Use the fault controls on the internal simulator port.

| Environment variable | Purpose |
| --- | --- |
| `PAYMENT_SECRET` | Required for new orders. Use the same value in the admissions service. |
| `PAYMENT_CALLBACK_URL` | Defaults to `http://admissions-api:3000/payments/callback`. |
| `EXAM_URL` | Defaults to `http://exam-api:3000`. |
| `WHATSAPP_RECEIPT_URL` | Optional destination for WhatsApp receipt webhooks. |

## Payment

| Route | Behavior |
| --- | --- |
| `POST /orders` | `{"id":"fee-<applicationId>","amount":5000}` creates one order and returns `201` with `{id, amount, status}`. Amount is a positive integer in minor currency units. A matching retry returns `200`. An amount mismatch returns `409`. |
| `GET /orders/:id` | Returns the order with status `pending` or `paid`. An unknown order returns `404`. |
| `PUT /__faults/orders/:id` | Set any of `timeout`, `duplicateCallback`, or `lateCallbackMs`. Omitted fields retain their values. Set booleans to `false` and delays to `0` to clear them. Controls can be set before order creation. |

The order settles asynchronously. The simulator sends a JSON callback `{orderId, status: "paid", amount}` and sets `x-payment-signature` to the hex HMAC-SHA256 of the exact body bytes. `timeout: true` makes `POST /orders` return `504` after recording the order. Status lookup and settlement remain available. `lateCallbackMs` delays delivery independently of settlement. `duplicateCallback: true` sends the same signed callback twice. The delivery faults are captured when the order is created. A matching retry leaves the original settlement and callback schedule in place.

## Scan hub

Call `POST /__hub/run` with `{"sheets":3,"seed":42,"breakAfter":1,"duplicate":true}`. `sheets` can also be an ordered array such as `[{"candidateId":"candidate1","shift":"S1"}]`. Use 1 to 100,000 sheets and an integer seed. The count form generates candidate IDs and cycles through shifts `S1`, `S2`, and `S3`.

The simulator registers an idempotent manifest with `POST /hub/batches`, queries `GET /hub/batches/:batchId`, and uploads only missing sheets as `application/octet-stream`. Sheet numbers are one-based. Forward an `Authorization` header if the exam API requires one. `breakAfter` caps new uploads for the call. With `breakAfter: 0`, the hub registers the batch without uploading missing sheets. Remove `breakAfter` to finish the same batch. `duplicate: true` additionally reuploads one newly accepted sheet, or one previously received sheet if no new sheets were uploaded. The response contains `{batchId, received, missing}` with arrays of sheet numbers as reported by exam.

## Notifications and department

| Route | Behavior |
| --- | --- |
| `POST /sms/send` | `{to, message}` returns `202` and `{id, status: "accepted"}`. The rolling limit is 100 sends per second. Excess sends return `429` with `Retry-After: 1`. Each accepted send has a 2% chance of silently dropping. |
| `GET /sms/receipts/:id` | Returns `{id, status: "delivered"}` for a delivered send and `404` if no receipt exists. |
| `POST /whatsapp/send` | `{to, message}` returns `202` and `{id, status: "accepted"}`. A delivery receipt is available after the configured delay and is posted to `WHATSAPP_RECEIPT_URL` when set. |
| `PUT /__faults/whatsapp` | `{lateReceiptMs}` sets the receipt delay for subsequent sends. Set it to `0` to clear the delay. |
| `GET /whatsapp/receipts/:id` | Returns `{id, status: "delivered"}` once the receipt is ready and `404` while it is absent. |
| `POST /department/results` | Accepts a JSON object and returns `202` with `{status: "accepted"}`. Returns `503` during a simulated outage. |
| `PUT /__faults/department` | `{down: true}` starts an outage and `{down: false}` clears it. |
