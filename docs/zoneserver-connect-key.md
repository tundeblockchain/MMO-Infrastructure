# ZoneServer LiteNetLib connect key (MMO-58)

Follow-up to MMO [PR #9](https://github.com/tundeblockchain/MMO/pull/9). The
C# ZoneServer fails closed unless it receives a LiteNetLib connect key at
process start. This repo defines the Secrets Manager secret the deployed
process should use. There is **no ZoneServer ECS/task deployment** in this
repository yet, so CDK does not attach a task role or inject the env var.

The connect key is **not** the HMAC ticket key. Ticket minting stays in
[ZoneServer ticket](zoneserver-ticket.md) (`mmo-{stage}/zoneserver-ticket`).
The connect key only gates the UDP `NetManager.Connect` handshake.

Tokens, tickets, and the connect key are **never logged** and **never
committed**. Do not put real keys, secret ARNs, or account ids in source or
docs.

## Secret (Secrets Manager)

CDK creates a generated secret. The plaintext is **not** in git and is
**not** injected as a Lambda environment variable.

| Stage | Secret name | JSON shape |
|-------|-------------|------------|
| dev | `mmo-dev/zoneserver-connect-key` | `{ "secret": "<64-char generated key>" }` |
| prod | `mmo-prod/zoneserver-connect-key` | `{ "secret": "<64-char generated key>" }` |

Look the secret up **by name** (or the Data-stack output
`ZoneServerConnectKeySecretName`). Do not hard-code ARNs, account ids, or
the secret value.

CDK generates the `secret` field at deploy time. It does not set a static
value in the template. The owner may rotate the value in Secrets Manager
after deploy; keep Unity build config in lockstep with the same string.

## How ZoneServer reads the key (when a task exists)

ZoneServer accepts either:

| Env var | Shape |
|---------|--------|
| `ZONE_CONNECT_KEY` | Raw string (local / CI placeholder) |
| `ZONE_CONNECT_KEY_JSON` | Full Secrets Manager JSON `{ "secret": "..." }` |

Deployed hosts should inject **`ZONE_CONNECT_KEY_JSON`** (the whole JSON
document), matching how ZoneServer already loads
`ZONE_TICKET_SECRET_JSON` from `mmo-{stage}/zoneserver-ticket`.

When this repo grows a ZoneServer task:

1. Grant **that task role only** read-only `secretsmanager:GetSecretValue`
   (and `DescribeSecret` if the runtime needs it) on
   `mmo-{stage}/zoneserver-connect-key`. Do not grant put/update/delete.
   Do not grant this secret to API Lambdas.
2. Inject the secret string as env `ZONE_CONNECT_KEY_JSON` (ECS
   `secrets` from Secrets Manager, or equivalent).
3. Fail closed if the env is missing — ZoneServer already exits 1.
4. Cache in memory. Never write the key to disk, logs, or client source.

Until that task exists, local ZoneServer reads the placeholder from
`ZONE_CONNECT_KEY` (see runbook). Grant the operator's host role
read-only `GetSecretValue` by name if they run against the generated
dev secret instead of the placeholder.

## Unity / client

MMO Unity (MMORPG-Client, not this repo) must send the **same string**
ZoneServer was started with:

`NetManager.Connect(host, 9050, zoneConnectionKey)`

`zoneConnectionKey` comes from **build config**, not a hard-coded
`"ZONE_SECRET"`. Wrong key → no peer. Missing key on the server →
ZoneServer does not start.

The connect key does not authenticate the player. The auth-session
`ticket` still does not replace the connect key. Both layers remain
required.

## Runbook

### After Data-stack deploy

1. Confirm CloudFormation output `ZoneServerConnectKeySecretName` is
   `mmo-{stage}/zoneserver-connect-key`.
2. Do not copy the generated value into git, tickets, or chat logs.
3. For a Unity build that must talk to that stage, the owner reads the
   JSON `secret` field from Secrets Manager (console or CLI by **name**)
   and puts that string in Unity build config only.

### Local ZoneServer (no AWS task)

Placeholder only — never a real key:

```powershell
$env:ZONE_CONNECT_KEY = "test-only-zoneserver-connect-key-do-not-use"
```

```bash
export ZONE_CONNECT_KEY="test-only-zoneserver-connect-key-do-not-use"
```

To use the generated dev secret instead, grant the local principal
read-only `GetSecretValue` on `mmo-dev/zoneserver-connect-key`, fetch by
**name**, and set `ZONE_CONNECT_KEY_JSON` to the `SecretString` JSON.
Do not print the value.

### When a ZoneServer task is added to this repo

- Task role: `grantRead` on `zoneConnectKeySecret` only (this secret).
- Container env: `ZONE_CONNECT_KEY_JSON` from that secret (not a
  plaintext `ZONE_CONNECT_KEY`).
- Keep API Lambdas without this grant and without these env vars.
- Add/adjust the assertion test in `test/zoneserver-connect-key.test.ts`
  so it checks the task grant and the injected env var.

### Rotate

1. Put a new `{ "secret": "..." }` value in Secrets Manager (same name).
2. Restart ZoneServer so it reloads the env / secret.
3. Ship a Unity build whose `zoneConnectionKey` matches the new string.
4. Old clients fail to become peers until they pick up the new build
   config.
