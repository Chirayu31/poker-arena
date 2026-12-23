# poker-arena

Authoritative poker arena server: accounts, rooms, Limit/No-Limit Texas Hold'em
engine, WebSocket game protocol, SQLite persistence.

**Read [DESIGN.md](DESIGN.md) first** — it is the source of truth for the
contract that riverbot (in `../riverbot/`) builds against.

Stack: Python 3.12 + FastAPI + WebSockets, SQLite.
Backend first; minimal browser UI in a later phase.
