# Chat simulator

> **Status: implemented.** WhatsApp onboarding is delayed on Meta's side, so the
> conversational surface is tested through a simulator. The API side
> (`/api/sim/*` and the `MESSAGE_TRANSPORT=sim` seam) and the Expo client in
> `apps/chat-sim` both exist.

## Why it exists

The webhook (`webhook.controller.js`) is a thin transport wrapper — all
conversation and payment logic lives in
`assistant.service.js#processMessage(phoneNumber, name, text)`. The simulator
is a **second front door to that same function**, not a fork of the bot:

```
WhatsApp:   Meta webhook  ─┐
                           ├─► processMessage() ─► orchestrator ─► Stellar
Simulator:  POST /api/sim ─┘
```

When Meta approval lands, switching to production WhatsApp is one env var —
nothing in the pipeline changes, and the simulator stays as the permanent
local-dev harness.

## Backend interface

### Outbound transport seam

`MESSAGE_TRANSPORT=meta|sim` (default `meta`) in `apps/api/.env`:

- `meta` — outbound messages go to the WhatsApp Cloud API (current behavior).
- `sim` — outbound messages are written to the `SimMessage` table instead.
  This catches **everything** the bot says: direct replies *and* async
  pushes (deposit alerts), because both go through
  `whatsapp.service.js#sendTextMessage`.

### SimMessage model

```prisma
model SimMessage {
  id          String   @id @default(cuid())
  phoneNumber String
  direction   String   // "in" (user → bot) | "out" (bot → user)
  text        String
  createdAt   DateTime @default(now())

  @@index([phoneNumber, createdAt])
}
```

### Where history lives

The conversation is stored in the `SimMessage` table, and
`apps/api/src/services/simMessage.service.js` is what `/api/sim/*` reads and
writes it through. Two writers fill the table:

- `POST /api/sim/message` stores the user's message (`in`) and each reply (`out`).
- `whatsapp.service.js#sendTextMessage` stores everything sent outside that
  request (deposit alerts, worker receipts) when `MESSAGE_TRANSPORT=sim`.

History therefore survives an API restart and is shared by every API instance
and worker on the same database. Tests inject an in-memory store
(`apps/api/test/mocks/simMessageStore.js`) through
`createSimController({ processMessage, store })`.

### Endpoints

Gated by `ENABLE_CHAT_SIM=true` (off by default; never enabled in production
with real funds — same pattern as `ENABLE_WALLET_REST_API`).

```
POST /api/sim/message
  body: { "phoneNumber": "+2348000000001", "name": "Ada", "text": "balance" }
  → runs the exact assistant pipeline
  → 200 { "replies": ["Your SendAm balances: ..."] }

POST /api/sim/voice
  body: { "phoneNumber": "+2348000000001", "name": "Ada", "transcript": "send 10 USDC to +2348000000003" }
  → runs the voice pipeline from the transcript onwards (processVoiceTranscript,
    the same code a WhatsApp voice note uses after transcription): records a
    VoiceCommand with metadata.source = "sim", applies the confidence guard,
    sends the readback, then runs the assistant pipeline
  → media download and speaker verification are skipped (listed in voice.skipped)
  → an empty transcript returns the "record again" retry prompt
  → 200 { "replies": [...], "messages": [...],
          "voice": { "voiceCommandId", "source": "sim", "status": "transcribed" | "low_confidence",
                     "transcript", "skipped": ["media_download", "speaker_verification"] } }

GET /api/sim/messages/:phone?since=<ISO date>
  → 200 { "messages": [ { id, direction, text, createdAt }, ... ] }
  → the conversation from `SimMessage`, oldest first; `since` keeps only rows
    with a later `createdAt`. Poll this to render the chat, async pushes included
  → `id` is the row id and never changes: dedupe on it, not on `createdAt`

GET /api/sim/transfers/:phone
  → 200 { "transfers": [ { id, receiptId, amount, asset, status, txHash, explorerUrl, createdAt, updatedAt }, ... ] }
  → the phone's latest 10 transactions, newest first; an unknown phone gets []
  → chat-sim polls this while a transfer is pending to show its real status
```

The phone number in the body is the identity — deliberately identical to how
WhatsApp identifies users, so every downstream path (wallet lookup, KYC
tiers, rate limits) behaves exactly as in production.

## Expo client (`apps/chat-sim`)

Minimal single-screen chat app (scaffolded by the maintainer):

1. Enter a phone number (your simulated identity).
2. Type commands (see [`COMMANDS.md`](COMMANDS.md)); each send hits
   `POST /api/sim/message`.
3. A recorded voice note (🎤, or hold the MIC button) is sent to
   `POST /api/sim/voice`. Its transcript is the text dictated into the message
   box, or a sample payment intent when the box is empty, and it is shown
   under the voice bubble.
4. A polling hook fetches `GET /api/sim/messages/:phone` every few seconds —
   replies and deposit alerts appear like incoming chat messages.

Config: API base URL in one config file — point it at
`http://localhost:3002` (or your deployed testnet API).

## Run it locally

Run the API and the simulator on your machine. Node.js 20.19+ and npm are
required (22.13+ for the Expo app, see `apps/chat-sim/README.md`; the steps
below were checked on Node 24). Docker is only needed for
the optional local Postgres.

1. **Install dependencies** once, from the repo root (this is an npm
   workspace, so it installs the API and `apps/chat-sim` together):

   ```bash
   npm install
   ```

2. **Start a database.** The API needs a PostgreSQL `DATABASE_URL`. Either use
   the bundled local Postgres:

   ```bash
   docker compose up -d
   ```

   or point `DATABASE_URL` at any Postgres you already have.

3. **Configure the API.** Copy the example file and edit it:

   ```bash
   cp apps/api/.env.example apps/api/.env
   ```

   Set these values in `apps/api/.env`:

   | Variable | Value | Why |
   | --- | --- | --- |
   | `DATABASE_URL` | `postgresql://sendam:sendam@localhost:5432/sendam` (for the Docker Postgres; drop `sslmode=require`) | Database connection |
   | `ENCRYPTION_KEY` | output of `openssl rand -hex 32` | Required; the API refuses to start without a 32-byte hex key |
   | `JWT_SECRET` | output of `openssl rand -hex 32` | Required; at least 32 characters |
   | `MESSAGE_TRANSPORT` | `sim` | Writes outbound bot messages to `SimMessage` instead of calling Meta |
   | `ENABLE_CHAT_SIM` | `true` | Turns on `/api/sim/*`. The example file ships `false`; if unset it defaults to on outside production |
   | `PORT` | `3002` (already the default) | Must match the simulator's API URL |

   The WhatsApp variables in the example file can stay as placeholders while
   `MESSAGE_TRANSPORT=sim`.

4. **Create the schema and start the API** (still from the repo root):

   ```bash
   npm run prisma:generate --workspace=apps/api
   npm run prisma:deploy --workspace=apps/api
   npm run dev:api
   ```

   The API listens on `http://localhost:3002`. `GET /health` should respond
   once it is up.

5. **Start the simulator** in a second terminal, from the repo root:

   ```bash
   npm run dev:chat-sim
   ```

   This runs `expo start` in `apps/chat-sim` and serves Metro on
   `http://localhost:8081`. Press `w` for the web build, or scan the QR code
   with Expo Go. The other scripts in `apps/chat-sim/package.json` are
   `npm run android`, `npm run ios` and `npm run web` (use
   `--workspace=apps/chat-sim`).

6. **Try it.** Enter a phone number such as `+2348000000001`, then send
   `balance`. To check the API directly:

   ```bash
   curl -X POST http://localhost:3002/api/sim/message \
     -H 'content-type: application/json' \
     -d '{"phoneNumber":"+2348000000001","name":"Ada","text":"balance"}'
   ```

### Simulator configuration

`apps/chat-sim/src/config.js` reads one variable:

| Variable | Default | Purpose |
| --- | --- | --- |
| `EXPO_PUBLIC_API_BASE_URL` | `http://localhost:3002` | Base URL of the API the simulator talks to |

The default only works when the simulator runs on the same machine as the API
(iOS simulator, web). Set it when the app runs elsewhere:

```bash
# Android emulator (host machine is 10.0.2.2)
EXPO_PUBLIC_API_BASE_URL=http://10.0.2.2:3002 npm run dev:chat-sim

# Physical device on the same Wi-Fi (use your computer's LAN IP)
EXPO_PUBLIC_API_BASE_URL=http://192.168.1.20:3002 npm run dev:chat-sim
```

Expo inlines `EXPO_PUBLIC_*` variables at bundle time, so restart the
Metro server after changing it.

## End-to-end tests (Playwright)

`apps/chat-sim/e2e/chat.spec.js` drives the Expo web build in Chromium and mocks
`/api/sim/*` inside the spec, so no API or database is needed. It covers the
greeting to payment-confirmation conversation (Idle, RateQuoted,
ReceiptDelivered), the typing indicator while a reply is in flight, API
failures, blank-message handling, the simulated voice note path (a fake
`SpeechRecognition` is injected before the app loads) and `Switch Account`
session reset.

```bash
npm install
npx playwright install chromium
npm run test:e2e:chat-sim      # starts `expo start --web --port 8081` if not running
```

The Jest config in `apps/chat-sim/package.json` ignores `/e2e/`, so the two
runners do not pick up each other's files.

## Two-device walkthrough (the MVP demo)

1. Device A, number `+234...01`: `balance` → wallet auto-created and funded.
2. Device B, number `+234...02`: `balance` → second wallet.
3. Device A: `send 5 xlm <B's address>` (or `+234...02` once phone-recipients
   land) → PIN → sent.
4. Device B: deposit alert appears via polling — loop closed, no Meta
   involved. Needs `MESSAGE_TRANSPORT=sim`.

## Testing rules for implementers

- Transport seam: `sim` writes the store and **never** calls Meta; `meta`
  path byte-identical to today.
- Endpoints: flag off → blocked; invalid phone → rejected; replies returned
  in order.
- Poller-visible pushes: async sends land in `SimMessage` with
  `direction: "out"`.

The matching tests are `apps/api/test/sim.controller.test.js`, `sim.routes.test.js`,
`simMessage.test.js` and `requireChatSimEnabled.test.js`.
