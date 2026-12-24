# Character ownership (MMO-57)

Stored `accountId` must equal the caller uid. Tokens, tickets, and the
internal API key are **never logged**. Do not commit secret values, ARNs,
account ids, or emails.

## uid source

| Caller | Auth | uid |
|--------|------|-----|
| Player GET | `Authorization: Bearer` Firebase ID token or game session JWT | Verified token `uid` / `accountId`. Query `accountId` is ignored. |
| Player PUT | not accepted | **401** `X-Internal-Api-Key is required`. PUT is not a player write path. |
| ZoneServer S2S | Header `X-Internal-Api-Key` | GET: query `accountId` (ticket uid). PUT: body `accountId` (ticket uid). |

The characters-save Lambda reads JSON field `apiKey` from Secrets Manager at
runtime (`INTERNAL_SAVE_API_SECRET_ARN` only; never a plaintext env var). The
value is cached in process memory with a short TTL so a rotated key is picked
up. The header is compared in **constant time**. Missing or wrong key → **401**.
If the secret cannot be read or has no `apiKey`, the handler fail-closes
(**500**, no write).

## DynamoDB

Characters are stored at:

- `PK` = `ACCOUNT#{uid}`
- `SK` = `CHAR#{characterId}`

`PUT` is an **update**, not a create. The Put is conditional and atomic:

```
attribute_exists(PK) AND attribute_exists(SK) AND accountId = :uid
```

`:uid` is the caller uid. The item is always written with the **existing**
`accountId` and **existing** `name`. Body `accountId` cannot reassign
ownership. Body `name` is ignored so `GSI1PK` (`NAME#…`) is not rewritten
without the uniqueness check that create uses.

## Status codes

| Endpoint | Not owned / not under this uid | Auth missing/wrong | Secret unreadable |
|----------|--------------------------------|--------------------|-------------------|
| `PUT /characters/{id}` | **403** `{ "error": "Character is not owned by this account" }` | **401** | **500** (no write) |
| `GET /characters/{id}` | **403** (same body as PUT) | **401** | **500** |
| `POST /characters/{id}/enter` | **404** `{ "error": "Character not found" }` | **401** |

## ZoneServer S2S contract (MMO PR 10)

| Item | Value |
|------|--------|
| Secret name | `mmo-{stage}/internal-save-api-key` |
| JSON field | `apiKey` |
| Header | `X-Internal-Api-Key: <apiKey>` |
| Load | `GET /characters/{characterId}?accountId={ticket uid}` (non-prod may persist missing starter swords; MMO-114) |
| Save | `PUT /characters/{characterId}` with JSON body; `accountId` = ticket uid |
| PUT 200 | `{ "character": { ... } }` — `accountId` is the stored owner |
| GET 200 | `{ "character": { ... } }` |
| GET/PUT 403 | Not owned. Item unchanged on PUT. |
| PUT 401 | Missing/invalid `X-Internal-Api-Key`, including a player JWT with no internal key |
| GET 401 | Missing/invalid `X-Internal-Api-Key` or Bearer JWT |
| GET/PUT 500 | Secret cannot be read or has no `apiKey`. Fail closed; no write. |

Look the secret up **by name**. Grant the ZoneServer host / task role
read-only `secretsmanager:GetSecretValue` on that name. Inject at runtime
(`ZONE_INTERNAL_API_KEY` or `ZONE_INTERNAL_API_KEY_JSON`). Do not hard-code
ARNs or the key value.
