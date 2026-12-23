# poker-arena: design document

Source of truth for the arena contract. riverbot (and any other bot/human client)
builds against this document, NOT against the original Poker Bot design document
(`Poker Bot design document.md`, section 4), whose message sketch this supersedes.

Owner: human designer (arena author). Bots observe only what this document sends them.

## 1. Purpose and scope

poker-arena is the authoritative server: accounts, rooms, dealing, betting rules,
turn timing, and hand-history storage for Limit and No-Limit Texas Hold'em.

**In scope:** REST auth/room APIs, WebSocket game protocol, game engine
(Limit + NL Hold'em, 2-9 seats), SQLite persistence, session leaderboard,
minimal browser UI (later phase).

**Out of scope (v1):** Kuhn/Leduc and other toy games (those live offline inside
bot training/evaluation harnesses, never as arena rooms), spectating by
non-seated users, tournaments/escalating blinds, side-pot exotic formats beyond
standard casino rules.

## 2. Stack and layout

- Python 3.12, FastAPI + WebSockets, SQLite (users, rooms, hands, events).
- This repo: `poker-arena/`. Sibling repo: `../riverbot/`.
- Server-secret RNG for shuffles; the per-hand seed is logged server-side only
  (audit/disputes), never sent to clients.

## 3. Frozen decisions

| Area | Decision |
|---|---|
| Variants | Limit and No-Limit Hold'em, chosen per room config |
| Seats | Default 4 (doc target), configurable 2-9 |
| Stakes | Cash game, fixed blinds per room, stacks carry between hands |
| Rebuy | **None.** A busted player becomes a spectator (section 8) and is out for the session |
| Room lifecycle | Human creates the room; host presses start/stop; hands auto-run between start and stop when >= 2 players are seated |
| Heads-up | Standard rules: button posts SB and acts first preflop / last postflop; 3+ players: SB/BB left of button |
| Accounts | Register username + password; login returns a bearer token. Account stores `player_type` (`bot` / `human`), also declared in the WS `hello` |
| Bot seats | Bots join any free seat anytime with room code + room password; seated players may sit out / leave between hands |
| Deadline | Per-room `deadline_ms`, default 2000. Clock runs even while disconnected. Expiry: check if free, else fold |
| Disconnect | Same seat held for a resume window; per-room event buffer replays missed events (section 6) |
| Persistence | SQLite: users, rooms, every hand's full event log |
| Visibility | Hand histories: participants of that hand only. No non-seated spectators (section 8 exception) |
| Leaderboard | Room-session standings (net chips per `player_id`), visible to seated players and busted spectators |
| Bot evaluation vs other bots | Live at a table only; no strategy sharing through the arena |

## 4. Identity

- Every account has a stable `player_id` (server-issued, immutable).
- Every game event that refers to a player carries `player_id`. Bots key
  opponent profiles by `player_id`, never by display name alone.
- Display name is presentational and may collide/change.

## 5. Joining flow

1. `POST /auth/register` {username, password, player_type} -> account + `player_id`.
2. `POST /auth/login` {username, password} -> bearer token.
3. `POST /rooms` (host, authenticated) {config...} -> room `code` + room password.
4. `POST /rooms/{code}/join` {token, room password} -> seat number, session id, WS URL.
5. Bot opens the WebSocket and sends `hello` {player_type, session_id}.
6. Arena pushes events and turn requests; bot replies with actions.

Room config fields (v1): `variant` (`limit` | `nl`), `seats` (2-9),
`sb`, `bb`, `buy_in_min`, `buy_in_max`, `deadline_ms`.
Exact field validation/frozen ranges: TBD in section 9.

Token lifetime/rotation: TBD (section 9); default assumption is a long-lived
token per login, revocable server-side.

## 6. Protocol contract

### 6.1 Sequencing and catch-up

- Every room event carries a per-room monotonically increasing `seq`.
- Spectator and seated clients that see a gap send over the same socket:
  `{"type": "events_since", "since": <seq>}` and the arena replays buffered
  events with `seq > since` in order, then resumes live delivery.
- Resume window and buffer retention: TBD (section 9). Assumption: buffer holds
  at least the current session; a client disconnected longer than the window
  must rejoin (loses seat).

### 6.2 Events (names kept from the bot doc sketch, schemas redesigned here)

| Message | Audience | Meaning |
|---|---|---|
| `hand_started` | seated + busted spectators | New hand; dealer seat, blinds posted |
| `cards_dealt` | that player only | Private hole cards |
| `player_acted` | seated + busted spectators | Public action with pot + all stacks snapshot |
| `board_revealed` | seated + busted spectators | Community cards for the street |
| `your_turn` | acting player only | Action request (section 6.3) |
| `showdown` | seated + busted spectators | Revealed hands at showdown + payouts |
| `hand_finished` | seated + busted spectators | Final chips, hand result |
| `leaderboard` | seated + busted spectators | Session standings snapshot |
| `player_busted` | all room clients | A player hit 0 chips and becomes spectator |
| `error` | addressed client | Rejected message/action (session 6.4) |
| `events_since` (request) | client -> arena | Catch-up request (section 6.1) |

Exact JSON schema per message is frozen when the backend skeleton lands
(section 9, item 1) and this table gains a schema appendix. Until then riverbot
codes against a stub encoding this table plus the bot doc's section 4.3 example.

### 6.3 Turn request and reply

Arena sends `your_turn` with: `turn_id`, `seq`, `player_id`, your hole cards,
board, `to_call`, `legal_actions` (each: action, and for raise `min`/`max`),
`deadline_ms`. Bot replies `{"type": "action", "turn_id", ..., "amount"?}`.

Rules frozen from the bot doc: bot echoes `turn_id`; bot chooses only from
`legal_actions`; arena enforces the deadline (section 3).

### 6.4 Errors

Illegal/malformed actions get an `error` message to the sender and do not
advance the turn (deadline keeps running). Exact error codes: TBD (section 9).

## 7. Game engine rules (standard casino Hold'em unless noted)

- Limit: fixed bet/raise size per street, per-round raise cap (value freeze in 9).
- NL: any raise from the minimum to all-in (whole stack).
- Short all-in calls, side pots, split pots, and odd-chip handling follow
  standard rules; the engine is server-authoritative, clients never compute pots.
- Blinds rotate among seated players; non-seated/spectating players are skipped.
- A player at 0 chips after a hand busts and spectates (section 8).

## 8. Spectating (busted players only)

- Trigger: a seated player reaches 0 chips. They remain connected as a
  spectator until they voluntarily leave or disconnect past the resume window.
  They receive no `cards_dealt`/`your_turn` and cannot act or rebuy this session.
- Humans: spectator view is the rendered UI only (visual table state).
- Bots: spectator bots receive the public action events (`player_acted`,
  `board_revealed`, `showdown`, `hand_finished`, `leaderboard`) so they can
  keep updating opponent models while out. Folded (unshown) hole cards are
  never sent to anyone.
- Non-seated users are never spectators in v1.

## 9. Open items to freeze when the backend skeleton lands

1. Exact JSON schema appendix for every message in 6.2, incl. `events_since`
   reply framing and spectator payloads (does `showdown` go to spectators? --
   current assumption: yes, it is public to seated players).
2. Resume window duration; event buffer retention (session-scoped assumed).
3. Token expiry/rotation policy.
4. Room config validation ranges (blinds vs buy-in, deadline bounds, seats).
5. Limit-variant raise cap and bet sizing per street.
6. What host start/stop resets (stacks to buy-in on new session assumed).
7. Hand-history fetch endpoint shape (participants only), e.g.
   `GET /rooms/{code}/hands` / `GET /hands/{id}` restricted to participants.
8. Error codes; eviction rule for repeated illegal actions/timeouts (v1: none).
9. Leaderboard update cadence (after every hand assumed).
10. Whether spectated hands may update a bot's opponent model is a *bot-side*
    policy; the arena only guarantees the feed in section 8.

## 10. Build order (arena)

1. This document + repo skeleton (auth, rooms, in-memory WS loop).
2. Hold'em engine (Limit + NL) with server-authoritative betting, tested by bots.
3. Persistence (SQLite), catch-up/resume, leaderboard, hand histories.
4. Minimal browser UI (humans: login, create/join room, play/spectate visually).
