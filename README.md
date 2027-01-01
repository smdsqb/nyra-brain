# nyra-brain

Cloud intelligence for **Nyra** — a smart-glasses companion for elderly users (ESP32-S3 frame, camera, mics, open-ear speakers). This repository is the **test harness**: a fully working laptop build that proves the entire Nyra brain on the Gemini Live API using the browser's real camera and microphone, so that everything later transfers to the glasses **unchanged at the API level**.

Stack: **Next.js 16 (App Router) + React 19 + TypeScript (strict)** · plain CSS, deliberately unstyled utility console · Gemini Live API via the official `@google/genai` SDK (v3) · hosted on **Vercel, region `bom1`**.

---

## Architecture

```
┌─────────────── browser (test harness / future glasses) ───────────────┐
│  getUserMedia webcam+mic                                              │
│      │ 16 kHz 16-bit PCM (AudioWorklet)      lib/sources.ts            │
│      │ 1 fps JPEG frames                                            │
│      ▼                                                             │
│  NyraLive (lib/live-client.ts) ── DIRECT WebSocket ──►  Gemini Live   │
│      ▲                        (ephemeral token, no server relay)   │
│      │ tool calls (read_aloud, sos_fall, …)                        │
└──────┼──────────────────────────────────────────────────────────────┘
       │ REST (fetch)
┌──────▼─────────── Next.js serverless routes ──────────────────────────┐
│ /api/session      mint ephemeral token (server-held GEMINI_API_KEY)   │
│ /api/schedule     medication schedule store                           │
│ /api/contacts     family contact list                                 │
│ /api/notify       notification pipeline → Twilio or simulated cards   │
│ /api/events       tool event log (GET/POST/DELETE)                    │
│ /api/verification pure state machine (lib/verification.ts)            │
│ /api/parse-label  structured label JSON (vision, responseSchema)      │
│ /api/directions   Google Maps w/ traffic, or OSM (Nominatim + OSRM)   │
│ /api/transit      live transit when keyed; honest "unavailable" else  │
│ /api/memory       session memory (names, preferences)                 │
└──────────────────────────────────────────────────────────────────────┘
```

**Why the browser connects directly:** Vercel serverless functions cannot hold long-lived WebSockets. `/api/session` mints a short-lived **ephemeral token** (`ai.authTokens.create`) with the model, persona, tools and audio config **locked in** via `liveConnectConstraints`. The browser (or the glasses) opens the Live WebSocket itself. `GEMINI_API_KEY` never reaches any client bundle.

---

## Quickstart (local)

```bash
git clone https://github.com/smdsqb/nyra-brain.git
cd nyra-brain
npm install
cp .env.example .env.local      # paste your GEMINI_API_KEY
npm run dev                     # http://localhost:3000
```

Then on the page: **Connect session** → allow camera + mic → talk to Nyra. Use the test buttons to drive every flow without an elderly user present.

Requirements: Node ≥ 20, a Chromium-family browser (AudioWorklet + getUserMedia), microphone + webcam.

### Tests

```bash
npm test                        # 10-case pill-verification matrix + edge cases (pure logic, no network)
npm run typecheck               # tsc --noEmit
BASE=http://localhost:3000 ./scripts/smoke.sh   # HTTP smoke of every endpoint (works without keys)
```

### Environment variables

| Variable | Required | Purpose | Absent → |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | **yes** | Server-side only: mints ephemeral Live tokens + label vision parsing. | `/api/session` returns an explicit 500; UI shows a clear error. |
| `GEMINI_LIVE_MODEL` | no | Live model id. Default `gemini-live-1` (production native-audio model per docs, Dec 2026). | default |
| `GEMINI_VISION_MODEL` | no | Text/vision model for `/api/parse-label`. Default `gemini-flash-latest`. | default |
| `MAPS_API_KEY` | no | Google Maps Platform: directions **with live traffic**. | OpenStreetMap fallback (Nominatim geocoding + OSRM routing) — real routes, **no traffic data** (stated honestly). |
| `TRANSIT_API_KEY` | no | Bus/train real-time via **TransitApp v4** (`apiKey` header; `TRANSIT_API_URL` overrides the base, default `https://external.transitapp.com`). | Nyra **says clearly that live timing is unavailable** and answers only from general schedule knowledge. Never invents timings. |
| `HERE_API_KEY` / `TRANSITLAND_API_KEY` | no | **Layer 3** stop departures where TransitApp has no coverage (Singapore LTA, Indian state carriers...): HERE Public Transit (`developer.here.com`, 250k tx/month free) and/or Transitland v2 (`transit.land`, register → API key). Used for "bus X from <stop>" asks. | Layer 3 skipped with an explanatory note; the honest last-resort answer is spoken. |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_FROM_NUMBER` | no | Real SMS + voice calls to family contacts. | Simulated alert cards + webhook-style log entries, marked `[SIMULATED]`. |

The app runs with **only `GEMINI_API_KEY` set**; every optional integration degrades to a working simulated mode with on-screen evidence.

### Deploy to Vercel

1. Push the repo (done — see below), then in Vercel: **Add New Project → Import** `smdsqb/nyra-brain`.
2. Framework preset auto-detects Next.js (`vercel.json` pins `{"framework":"nextjs","regions":["bom1"]}` — Mumbai).
3. **Settings → Environment Variables:** add `GEMINI_API_KEY` (Production + Preview). Add the optional keys when you have them.
4. Deploy. All routes are serverless-compatible (no long-lived sockets, no node-only APIs in the client bundle).
5. Open the deployment URL, click **Connect session**, allow camera/mic.

> On Vercel, allow the site's camera/mic in the browser (HTTPS is automatic, which getUserMedia requires).

---

## Test harness UI (`/`)

Single page, zero design effort:

- **Video preview** — webcam via getUserMedia, *Capture frame* button. **Full-time video**: the 1 fps feed streams for the whole session, no toggle — Nyra's eyes are always on. She glances whenever she wants (no permission needed) and can call the `look_around` tool for a sharp 3-frame burst whenever she decides to.
- **Mic level meter + mute** — AudioWorklet captures 16 kHz 16-bit PCM; Nyra's voice plays back at 24 kHz. Barge-in (user interruption) drains playback instantly.
- **Conversation transcript** — user + Nyra turns, with live partial transcription.
- **TOOL EVENT LOG** — every function call, result, language detection, notification and verification transition, timestamped, monospace.
- **Status chips** — connection state, **voice round-trip latency** (last + rolling avg, target < 2 s), detected language, session duration, verification state, SOS cancel window.
- **Test buttons** — *Simulate dose time*, *Simulate fall (SOS)*, *Inject test schedule*, *Clear session*, plus *Dose verify (direct)*, *Inject memory*, *Recall test*, *Test read-aloud*, *Cancel SOS*.
- **Alert cards** — simulated calls, notifications and SOS fan-outs appear here (placeholder for the future caregiver app), with per-contact fan-out results.

## Voice round-trip latency

The RTT chip measures **end of user speech → first audio byte of Nyra's reply**: the harness timestamps every outgoing mic chunk and reports the delta when the first model-turn audio arrives after it (clamped to sane ranges, EMA-averaged). The product bar is < 2 s — the chip turns green/amber accordingly.

> **Status in this build:** the measurement instrument is implemented and visible, but it reports `—` until a session actually connects, because no `GEMINI_API_KEY` was available in the build sandbox. With a key set, the chip fills in from real sessions.

## Nyra persona (locked into the ephemeral token)

Warm, unhurried, slightly witty, never clinical; short sentences; repeats and simplifies on request; always announces before capturing ("let me look at that"); addresses the user respectfully. Auto-detects and mirrors the user's language (Hindi, Hinglish, Bengali, Tamil, 90+), switches mid-conversation without ever commenting on the switch. Hard rules: no diagnosis/medical advice; medication answers defer to the verification protocol; emergencies follow the SOS flow; never mentions being an AI model. Full text: `lib/prompts.ts`.

Language per turn is verified via the tool event log: each user turn is script-scanned (`lib/nyra-tools.ts → detectLanguage`) and logged as `language → turn_language` (Devanagari → Hindi, Bengali, Tamil, Telugu, Latin-script Hinglish heuristics, etc.).

---

## Feature status in this build

| # | Feature | Status | Notes |
| --- | --- | --- | --- |
| 1 | Read-aloud (labels, bills, currency) | **Built** (needs key to run) | Model calls `read_aloud` → harness bursts 3 frames into the session → model reads text verbatim; blurry/dark → asks to hold steady, retries once. |
| 2 | Medication verification (headline) | **Built + unit-tested 10/10** | Pure state machine `lib/verification.ts`; burst capture → `/api/parse-label` (structured JSON) → fuzzy match (brand/generic aliases, numeric strength, expiry vs today, dose window, duplicate) → CONFIRM (haptic + family notified) / WARN_AND_STOP / NEED_BETTER_PHOTO. |
| 3 | Fall detection + SOS | **Built** | Voice keyword ("help me" / "I fell" → model calls `sos_fall`) + *Simulate fall* button. 2 photos, browser geolocation, fan-out to 3 contacts (Twilio SMS+voice when keyed, else simulated cards), spoken reassurance, 60 s "I'm okay" cancel window (cancel tested). |
| 4 | Directions / traffic / transit | **Built** | `get_directions` → Google (traffic) or OSM/OSRM fallback (real route verified in smoke test); `get_transit` → TransitApp v4 real-time departures/journeys when keyed (Routes API new as fallback), otherwise explicitly says live timing is unavailable with the exact reason in the tool log. |
| 5 | Multilingual | **Built** (needs key for voice) | Persona-locked auto language mirroring + per-turn script detection logged in the tool event log. |
| 6 | Calls to contacts | **Built** | "call Maya" → announced **before** dialing ("Calling Maya now") → Twilio call or simulated card. Unknown contact → ask once → offer the list. Never dials silently. |
| 7 | Family notifications | **Built + smoke-tested** | `/api/notify` + alert cards for dose taken/skipped, medication warning, fall alert/cancel, low battery, leave-area, calls — all persisted to `/api/events` with timestamp + severity. |
| 8 | Companion conversation + memory | **Built** (needs key for voice) | Camera-aware small talk via the 1 fps feed; `remember` / `recall_memory` tools backed by `/api/memory`; *Inject memory* + *Recall test* buttons for the session-recall test. |

Simulated vs real in this sandbox: GitHub push — real; OSM/OSRM directions — real network call (verified); everything needing `GEMINI_API_KEY`, Twilio or a transit feed — fully implemented but **runs in degraded/simulated mode** until the owner adds keys (by design).

## 10-case pill-verification test matrix — REAL RESULTS

`npm test` → **20/20 passing** (10 matrix cases + 10 robustness edges). Run: `npx tsx --test tests/verification.test.ts`, Node v24.23.0, 2026-12-19.

| # | Case | Expected outcome | Result |
| --- | --- | --- | --- |
| 1 | Correct bottle (Glycomet 500 mg, valid expiry, morning dose due) | CONFIRM: confirmation spoken, haptic, dose recorded, family notified `dose_taken` | **PASS** |
| 2 | Wrong bottle (Atorvastatin 10 mg vs schedule) | WARN_AND_STOP: loud refusal, `medication_warning` **critical** to family, no dose recorded | **PASS** |
| 3 | Wrong strength (Glycomet 1000 mg vs scheduled 500 mg) | WARN_AND_STOP: "right medicine but the wrong strength", refusal | **PASS** |
| 4 | Expired bottle (expiry 2026-12-18 vs today 2026-12-19) | WARN_AND_STOP: "that bottle has expired", critical notification | **PASS** |
| 5 | Blurry photo | NEED_BETTER_PHOTO (ask to hold steady), retry succeeds → CONFIRM; exactly 1 retry consumed | **PASS** |
| 6 | Two bottles in frame | WAIT_FOR_BOTTLE: "show me just the one"; retry budget untouched; single-bottle retry → MATCH | **PASS** |
| 7 | No bottle shown (twice) | One polite re-ask, then abort: `verification_aborted` warning to family, nothing recorded | **PASS** |
| 8 | Dose already taken today | WARN_AND_STOP: duplicate refused loudly, critical notification | **PASS** |
| 9 | Evening dose of a morning-only medicine (Telma 40) | Warn ("that's your morning medicine"), explicit yes/no confirm gate; yes → recorded+haptic; no → `dose_skipped` | **PASS** |
| 10 | Schedule empty | Calm "nothing scheduled", no capture, no notification, session closed | **PASS** |

HTTP-level behaviour of the same machine over `/api/verification` is covered by `scripts/smoke.sh` → **25/25 passing** (includes the wrong-drug refusal, the WRONG_TIME confirm gate over HTTP, dose-window persistence across events, and simulated fan-out). The same `lib/verification.ts` runs unchanged for the future glasses backend.

## Device contract (for the ESP32-S3 glasses)

Everything the glasses will call is already HTTP-shaped:

| Endpoint | Method(s) | Purpose |
| --- | --- | --- |
| `/api/session` | GET | Mint ephemeral Live token `{token, model, expireTime}` — device opens the Live WebSocket itself (same as the browser does today). |
| `/api/schedule` | GET / POST / DELETE(?id=) | Medication schedule items. |
| `/api/contacts` | GET / POST | Family contacts (supports `{replace:true, contacts:[...]}`). |
| `/api/notify` | GET / POST | Notification pipeline; `fanout:true` reaches all contacts (or `fanoutContactId`), `voice:true` uses a Twilio call. |
| `/api/events` | GET / POST / DELETE | Tool event log: GET (?limit=), POST (device/client evidence logging), DELETE = clear session. |
| `/api/verification` | GET / POST | Verification state machine: GET state; POST `{action: start \| bottle_shown \| frames_captured \| label_parsed \| parse_failed \| user_confirmed \| cancel \| reset}` → returns `{session, effects[], match?}`. |
| `/api/parse-label` | POST | `{frames: [base64JPEG ≤3]}` → strict label JSON. |
| `/api/directions` | POST | `{destination, origin?: {lat,lng}}` → steps + traffic availability. |
| `/api/transit` | POST | `{query, origin?: {lat,lng}}` → `{live: boolean, note?: string}` — **TransitApp v4 primary** (stop search → live departures; journey `plan` for 'from X to Y'; `apiKey` header), Google **Routes API (new)** transit as fallback, honest `live:false` with a `note` spelling out exactly what was tried otherwise. |
| `/api/memory` | GET / POST / DELETE | Session memory. **DELETE `?key=`** is the FORGET endpoint (auth-protected): removes one fact for good. |
| `/api/auth/*` | POST / GET | **Household accounts for the companion app**: `register` (first run — mints the six-digit household code, shown once), `login` `{code, deviceName?}` → bearer token (30-day TTL, calm lockout after 10 wrong tries), `session` (Bearer → verify a stored token), `logout` (Bearer → revoke that device's session). |
| `/api/agent` | POST | **Mega-mind free lanes**: `{text, origin?}` → router picks the agent lane (function-calling loop: directions/transit/notify/memory + Google Search grounding) or the fast lane (direct answer) → `{lane, model, reply, toolsUsed}`. |
| `/api/stt` | POST | `{audio (base64), mimeType}` → `{text}` — server speech-to-text (browser-independent fallback for talk mode). |
| `/api/tts` | POST | `{text}` → `{audio (WAV), voice}` via gemini-2.5-flash-preview-tts; `fallback:"browser"` if the model is unavailable on the key. |
| `/api/proactive` | POST | Survey session state (doses due, pending verification, quiet time) → `{nudge}` or `{nudge: null}` — the tick behind "Nyra speaks first". No cooldown. |
| `/api/pair` | GET / POST | Glasses ↔ companion app pairing. POST `{action:"start"}` → 6-digit code (Nyra speaks it); `{action:"claim", code, name?, pushToken?, platform?}` binds the app; `{action:"remove", id}` unpairs. |

## Notifications without SMS: companion-app pairing + push

SMS/Telnyx/Telegram are **fallbacks** for family members without the app. The primary channel is **push to the paired companion app**:

1. Glasses (or harness) `POST /api/pair {action:"start"}` → server mints a 6-digit code (10-minute TTL, single-claim).
2. **Nyra speaks the code** — the glasses have no display, so she is the screen: "Open the Nyra app and enter 4 8 2 9 1 3".
3. The app claims it: `POST /api/pair {action:"claim", code, name:"Maya's phone", pushToken:"<FCM token>", platform:"android"}`. The push token rides along in the same call — one round trip, paired.
4. From then on every notification (`pushNotification`) is delivered to all paired apps by push (FCM when `FIREBASE_SERVER_KEY` is set; simulated in the tool log otherwise) **and** to contacts by SMS/Telegram only if `fanout:true` was requested.

Same pairing pattern as YouTube TV / Bluetooth: the human carries the secret because the glasses cannot display or type. Re-pair = new code; unpair = `action:"remove"`.

## Household accounts (companion app login)

The family app signs in with a **six-digit household code** — the same "the human carries the secret" shape as the pairing code:

1. First device calls `POST /api/auth/register {name?}` → the deployment gets THE household (one per deployment; a second register is refused with an honest 409). The response contains the six-digit code **exactly once** — the family writes it down and shares it; only its sha-256 is stored.
2. Every other device calls `POST /api/auth/login {code, deviceName?}` → a bearer session token (30-day TTL). Tokens are stored hashed; webcrypto-generated.
3. Wrong attempts count up calmly: 10 wrong tries lock the door for 15 minutes.
4. `GET /api/auth/session` (Bearer) verifies a stored token at app start; `POST /api/auth/logout` (Bearer) signs out one device, leaving the others signed in.
5. `DELETE /api/memory?key=<key>` (Bearer) is the trust-product FORGET: removes one memory for good, logged as `memory_forgot`.

The device-contract endpoints (glasses surface) intentionally stay tokenless — the glasses pair via the spoken challenge, not a household login.

## Mega-mind: one Nyra, several model lanes

`lib/megamind.ts` routes every turn to the cheapest lane that can serve it, because the Live model is hard-capped on the free tier (measured on the user's key: 5 RPM / 65K TPM / 20 sessions/day):

- **live** — `gemini-live-1`: camera, surroundings, SOS/verification voice flow. Only lane that sees video.
- **agent** — DISCOVERY-FILTERED function-calling ladder (official codes, quality-first): `gemini-3.6-flash` → `gemini-3.8-flash` → `gemini-3-flash-preview` → `gemini-helium` → `gemini-4-hydrogen` → flash-lites. Full server access (directions, transit, family notifications, memory) + Google Search grounding; up to 5 rounds; a 429 cools that model 60 s and the next takes over MID-request.
- **fast** — `gemini-2.5-flash-lite` (free tier): generic questions answered directly at zero Live cost.

The **conductor** (`conductorContext`) injects the same brief into every lane — current time, long-term facts, the last 10 shared turns — so whichever model answers, the user hears one person. Turns are recorded back into `store.conversation`. The persona (`lib/prompts.ts`) explicitly forbids mentioning lanes or models: Nyra is one person on a call with full access. Proactive initiative: `POST /api/proactive` surveys state and composes a nudge or SKIP — no cooldown, real time; the composer itself decides when silence is better. Typed text reaches the free lanes through `POST /api/agent` even with no Live session (the harness text input falls back to it automatically).

**Media-source abstraction — swap hardware, not the brain:** `lib/sources.ts` defines the `MediaSource` interface (start / captureFrame / captureBurst / setMuted / attachVideo / stop) with two implementations:

- `LaptopSource` — today: getUserMedia webcam + mic, AudioWorklet → 16 kHz PCM, canvas frames.
- `DeviceSource` — later stub: same interface for the ESP32-S3 transport (frames + PCM arrive from the glasses). Swap `createSource("laptop")` → `createSource("device")` in `app/page.tsx` (or a future device client) and nothing else changes: `lib/live-client.ts`, `lib/nyra-tools.ts`, the verification flow and every API route are hardware-agnostic.

On-device flow for dose verification on the glasses: capture burst → `POST /api/parse-label` → `POST /api/verification` with `label_parsed` → execute returned `effects` (speak via the Live session, haptic on-device).

## Session continuity & limits

The Live API enforces per-session limits (~15 min audio-only, ~2 min with video on older previews). The client enables `sessionResumption`, stores every `newHandle`, and transparently reconnects (1 s→8 s capped backoff) when the server closes — the 10-minute continuous-session requirement is met by reconnection rather than by hoping for no limits. Ephemeral tokens: `uses: 4`, 45-min expiry, 10-min window to start (reconnects via resumption do not consume uses). AudioWorklets, tracks, AudioContexts and timers are all released on unmount / pagehide.

## Limitations (honest list)

- **Persistent store** (`lib/store.ts`): memory, conversation, schedule, dose records, contacts and pairings SURVIVE restarts — JSON file at `NYRA_DATA_DIR` (default `./data`, falls back to the OS temp dir on read-only serverless FS). Nyra remembers between sessions. Production scale still wants a durable DB behind the same REST shapes.
- **Contacts are seeded demo config** (Maya / Arjun / Priya, no numbers on file) → fan-out is simulated until real numbers are POSTed and a notify provider is configured (Twilio / Telnyx / Telegram — priority in `lib/channels.ts`).
- **OSM fallback** uses public Nominatim/OSRM demo servers (rate-limited, no SLA, no traffic data). Add `MAPS_API_KEY` for Google quality + traffic.
- **Transit**: TransitApp v4 client (search_stops / stop_departures / plan, all real-time); queries like "when is the next bus from A to B" get a full journey plan, plain "when is my bus" gets live stop departures. Every failure is logged with the exact reason (HTTP status, Google error, missing config).
- **Latency & 10-minute soak** were not measurable in the build sandbox (no Gemini key); the instruments are built and the paths are unit/smoke tested.
- `gemini-live-1` model id is current per docs (Dec 2026); override with `GEMINI_LIVE_MODEL` if it moves.

## Troubleshooting

- **`Token mint failed: {"error":{"message":"","code":404,"status":"Not Found"}}`** — the mint client was hitting the wrong API version. Ephemeral tokens exist **only** under `v1alpha`; the SDK default path returns a bare 404. Fixed in `/api/session` (`httpOptions: { apiVersion: "v1alpha" }`). `scripts/verify-token-path.ts` proves the request paths: SDK default → `/v1/auth_tokens` (Google 404s with the empty message), fixed → `/v1alpha/auth_tokens`. If a 404 persists after pulling, confirm the key is a **Gemini Developer API key** (aistudio.google.com/apikey) — Vertex AI / service-account keys have no ephemeral-token endpoint.
- **Connects, then closes immediately** — check the model id your key can serve: default `gemini-live-1`; set `GEMINI_LIVE_MODEL` (e.g. `gemini-2.5-flash-native-audio-preview-09-2025`) as a fallback.
- **No audio out** — click **Connect session** (a user gesture must start the AudioContext) and let the mic permission land.

## Security

- `GEMINI_API_KEY` is server-only (`.env.local` / Vercel env). The client authenticates with single-use ephemeral tokens whose model/persona/tools are locked server-side.
- `.gitignore` excludes `node_modules`, `.next`, `.env*`; no key is or was ever committed. The GitHub PAT used to create/push this repo is never printed, logged or stored in the repo.
