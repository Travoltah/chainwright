# Telco Sim: a stand-in SMS centre

Telco Sim (`services/telco-sim`) plays the SMS centre for the system you test. Point the system's SMS settings at
Telco Sim instead of a real SMSC or SMS provider. It accepts each message over SMPP 3.4 or a small HTTP API and keeps
it in an inbox. SMS steps read that inbox to check that a message arrived (the design is in
[ADR 0045](../adr/0045-sms-via-telco-sim.md); the steps themselves arrive in build plan 9.3).

Messages are kept in memory, the latest 10,000, and are gone when Telco Sim restarts. Nothing is sent to a phone.

## Start it

Telco Sim runs in Docker Compose under the `telco` profile, and under `demo` with the end-to-end demo
([Docker Compose](../operations/docker-compose.md)). It reads two secrets from `deploy/compose/secrets/`:

| Secret file | What it is |
|---|---|
| `telco_sim_token` | The bearer token for the HTTP API and the inbox page |
| `telco_sim_smpp_password` | The password SMPP binds give. SMPP 3.4 allows at most 8 characters |

`npm run demo:seed` writes both when they are missing. To write your own:

```bash
cd deploy/compose
printf '%s' 'choose-a-long-random-token' > secrets/telco_sim_token
printf '%s' 'pick8chr'                   > secrets/telco_sim_smpp_password
docker compose --env-file .env --profile telco up -d telco-sim
curl http://127.0.0.1:8072/health
```

Open <http://127.0.0.1:8072> for the inbox page. Enter the token once (it stays in that browser tab only); the page
refreshes every 2 seconds and can filter by number.

Compose publishes both ports on `127.0.0.1` only. Inside Compose, other services reach it as `telco-sim`.

## Send over SMPP

| Setting | Value |
|---|---|
| Host and port | `telco-sim:2775` inside Compose, `127.0.0.1:2775` from this machine |
| System id | `esme` (set `TELCO_SIM_SMPP_SYSTEM_ID` in `.env` to change it) |
| Password | the `telco_sim_smpp_password` secret |
| Bind | `bind_transmitter` or `bind_transceiver` (and `bind_receiver` for receipts only) |

Telco Sim answers `submit_sm` with a message id, `enquire_link`, and `unbind`. Anything else gets a `generic_nack`.
It decodes text in data coding 0 (the GSM 7-bit alphabet, one character per octet), 1 (ASCII), 3 (Latin-1) and
8 (UCS-2); other data codings are read as Latin-1. Text can be in `short_message` or the `message_payload` TLV. Long
messages sent in parts, with a user data header (8-bit or 16-bit reference) or with the SAR TLVs, are joined into one
inbox message once every part has arrived (parts that never complete are dropped after 10 minutes).

When a `submit_sm` asks for a delivery receipt (`registered_delivery` 1), Telco Sim sends a `deliver_sm` receipt in
the usual format, `id:<message id> sub:001 dlvrd:001 submit date:... done date:... stat:DELIVRD err:000 text:...`,
with the `receipted_message_id` and `message_state` TLVs. It goes back on the same connection for a transceiver
bind, or to a receiver bound with the same system id.

A wrong system id or password is refused with `ESME_RINVSYSID` or `ESME_RINVPASWD`, a `submit_sm` before a bind (or on
a receiver bind) with `ESME_RINVBNDSTS`, and a second bind on one connection with `ESME_RALYBND`.

### A client in Node

The package exports the SMPP client its tests use, built on the same codec:

```ts
import { SmppClient } from '@chainwright/telco-sim';

const smpp = await SmppClient.connect({ host: '127.0.0.1', port: 2775, systemId: 'esme', password: '...' });
const ids = await smpp.send({ from: 'DemoMoney', to: '254700000001', text: 'Cash-out TX9F2K: KES 500 paid.', receipt: true });
const receipt = await smpp.nextDelivery();
await smpp.unbind();
```

It picks the GSM alphabet when every character fits and UCS-2 otherwise, and splits long text into parts.

## Send over HTTP

```bash
TOKEN=$(cat deploy/compose/secrets/telco_sim_token)
curl -X POST http://127.0.0.1:8072/api/messages \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"from": "DemoMoney", "to": "254700000001", "text": "Your code is 482913"}'
```

`from` and `to` are at most 21 characters, `text` at most 1,600. The answer (201) is the stored message.

## Read the inbox

```bash
curl -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:8072/api/messages?to=254700000001&limit=10'
```

```json
{
  "now": "2026-12-15T09:30:02.114Z",
  "messages": [
    { "id": "3f9a0c21be", "from": "DemoMoney", "to": "254700000001", "text": "Your code is 482913",
      "receivedAt": "2026-12-15T09:30:01.870Z", "via": "http" }
  ]
}
```

| Query | Meaning |
|---|---|
| `to` | Only messages to this number. A leading `+`, spaces and dashes are ignored, so `+254 700 000001` matches `254700000001` |
| `since` | Only messages that arrived at or after this time: an ISO time or milliseconds since 1970 |
| `now` | The caller's current time, in the same forms. When given, `since` is moved by the difference between Telco Sim's clock and the caller's, so machines whose clocks disagree never match an older message |
| `limit` | At most this many, newest first: 1 to 500, default 50 |

Messages come newest first. `now` in the answer is Telco Sim's clock.

## Settings

The Compose service sets these; when you run `node services/telco-sim/dist/main.js` yourself, set them in the
environment.

| Variable | Default | Meaning |
|---|---|---|
| `TELCO_SIM_TOKEN` (or `TELCO_SIM_TOKEN_FILE`) | required | The HTTP bearer token |
| `TELCO_SIM_SMPP_PASSWORD` (or `_FILE`) | required | The SMPP password, at most 8 characters |
| `TELCO_SIM_SMPP_SYSTEM_ID` | `esme` | The SMPP system id, at most 15 characters |
| `TELCO_SIM_HOST` | `127.0.0.1` (`0.0.0.0` in the image) | The address both servers listen on |
| `TELCO_SIM_HTTP_PORT` | `8072` | HTTP API and inbox page |
| `TELCO_SIM_SMPP_PORT` | `2775` | SMPP |
| `TELCO_SIM_MAX_MESSAGES` | `10000` | How many messages the inbox keeps |

## What it does not do

- It does not send messages to the system under test (a customer texting a keyword). Receipts are the only
  `deliver_sm` it sends.
- It does not test the operator network, handsets, or a real provider's delivery.
- It does not keep messages across restarts. Message text can hold one-time PINs, so it stays in memory only and the
  inbox needs the token.
