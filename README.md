# webhook-reliability-kit

Receives leads from signed webhooks and writes them to a CRM without duplicates, even when the CRM is
down, the sender retries, or the worker stops halfway. TypeScript on Node 24, SQLite as the
queue, one runtime dependency (`jose`).

```bash
npm install
npm run demo
```

```
enqueue         { id: 1, duplicate: false }
enqueue again   { id: 1, duplicate: true }
t+    0 ms      queued CRM answered 503
t+ 1000 ms      queued CRM answered 429
t+ 3000 ms      done
CRM writes      1
```

## How a lead travels

```mermaid
flowchart LR
  A[n8n form or any sender] -->|HMAC + idempotency key| B[HTTP API]
  B --> C[(SQLite queue)]
  C --> D[Worker]
  D --> E{Triage: model, then rules}
  E -->|sure| F[CRM over OAuth2]
  E -->|not sure| G[Waits for a person]
  F -->|429 or 5xx| C
  F -->|other 4xx or 5 attempts| H[Dead letters]
  G -->|approve| C
  H -->|replay| C
```

## Decisions

| Problem | What the code does |
|---|---|
| The sender retries a request that already worked | `idempotency_key` is UNIQUE in the database, so the second insert finds the first job |
| The worker dies after the CRM write and before saving the result | The job runs again with the same key, and the CRM is asked to ignore the repeat. Delivery is at least once, so this needs a CRM that supports it |
| A slow worker finishes after its job went to another one | Each claim has a number. A result from an old claim is ignored |
| A job crashes the worker every time | It is dead-lettered after the last attempt instead of looping |
| Every failed job comes back at the same moment | Exponential backoff with jitter, and `Retry-After` is respected |
| Many calls need a new OAuth2 token at once | They share one refresh |
| The model is down or answers nonsense | Keyword rules take over, and a person decides when the rules do not match |
| A customer writes a phone number in the message | It is removed before the text is sent to the model |

## API

| Route | Protection |
|---|---|
| `POST /webhooks/leads` | HMAC signature no older than 5 minutes, rate limit, 64 KB body limit |
| `GET /jobs?status=dead`, `GET /metrics` | JWT with scope `jobs:read` |
| `POST /jobs/:id/approve`, `POST /jobs/:id/replay` | JWT with scope `jobs:write` |
| `GET /health` | none |

`npm start` needs `WEBHOOK_SECRET`, `JWT_SECRET`, `CRM_BASE_URL`, `CRM_TOKEN_URL`,
`CRM_CLIENT_ID` and `CRM_CLIENT_SECRET`. Set `LLM_BASE_URL` and `LLM_MODEL` to turn the model on.

## n8n

[`n8n/lead-intake.json`](n8n/lead-intake.json) is a form that builds, signs and sends a lead.
Import it, then set `WEBHOOK_SECRET` and `KIT_URL` for the n8n process.

## Tests

`npm test` runs 22 tests over real HTTP and SQLite, against a fake CRM that returns errors,
revokes tokens and counts writes.

## Limits

- SQLite means one machine. Several machines need Postgres with `FOR UPDATE SKIP LOCKED`.
- The CRM adapter speaks a small generic API. HubSpot or Salesforce need their own adapter
  behind the `Crm` interface.
- JWTs use one shared secret. A public API should verify keys from an identity provider.
