# Character ownership (MMO-57)

Stored `accountId` must equal the caller uid. Tokens, tickets, and the
internal API key are **never logged**. Do not commit secret values, ARNs,
account ids, or emails.

## uid source

| Caller | Auth | uid |
|--------|------|-----|
| Player | `Authorization: Bearer` Firebase ID token or game session JWT | Verified token `uid` / `accountId`. Query and body `accountId` are ignored. |
| ZoneServer S2S | Header `X-Internal-Api-Key` | GET: query `accountId` (ticket uid). PUT: body `accountId` (ticket uid). |

The internal key is compared in **constant time** to the value from Secrets
Manager. Missing header (and no JWT) or wrong key → **401**. Missing
configured key fail-closes as **401**.

## DynamoDB

Characters are stored at:

- `PK` = `ACCOUNT#{uid}`
- `SK` = `CHAR#{characterId}`

`PUT` is an **update**, not a create. The Put is conditional and atomic:

```
attribute_exists(PK) AND attribute_exists(SK) AND accountId = :uid
```

`:uid` is the caller uid. The item is always written with the **existing**
`accountId`. Body `accountId` cannot reassign ownership.

## Status codes

| Endpoint | Not owned / not under this uid | Auth missing/wrong |
|----------|--------------------------------|--------------------|
| `PUT /characters/{id}` | **403** `{ "error": "Character is not owned by this account" }` | **401** |
| `GET /characters/{id}` | **403** (same body as PUT) | **401** |
| `POST /characters/{id}/enter` | **404** `{ "error": "Character not found" }` | **401** |

## ZoneServer S2S contract (MMO PR 10)

| Item | Value |
|------|--------|
| Secret name | `mmo-{stage}/internal-save-api-key` |
| JSON field | `apiKey` |
| Header | `X-Internal-Api-Key: <apiKey>` |
| Load | `GET /characters/{characterId}?accountId={ticket uid}` |
| Save | `PUT /characters/{characterId}` with JSON body; `accountId` = ticket uid |
| PUT 200 | `{ "character": { ... } }` — `accountId` is the stored owner |
| GET 200 | `{ "character": { ... } }` |
| GET/PUT 403 | Not owned. Item unchanged on PUT. |
| GET/PUT 401 | Missing or invalid `X-Internal-Api-Key` |

Look the secret up **by name**. Grant the ZoneServer host / task role
read-only `secretsmanager:GetSecretValue` on that name. Inject at runtime
(`ZONE_INTERNAL_API_KEY` or `ZONE_INTERNAL_API_KEY_JSON`). Do not hard-code
ARNs or the key value.
