"use strict";

// All server data reaches the page through textContent, never innerHTML.
const $ = (id) => document.getElementById(id);
const store = {
  get: (k) => JSON.parse(sessionStorage.getItem(k) || "null"),
  set: (k, v) => sessionStorage.setItem(k, JSON.stringify(v)),
  del: (k) => sessionStorage.removeItem(k),
};

let auth = store.get("auth");
let seat = store.get("seat"); // {code, session_id, ws_url}
let hosting = store.get("hosting");
let socket = null;
let view = null; // table state built from welcome + events
let timer = null;

const notice = (text) => { $("notice").textContent = text || ""; };

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function cards(codes) {
  const suits = { c: "♣", d: "♦", h: "♥", s: "♠" };
  return (codes || []).map((c) =>
    el("span", c[0].replace("T", "10") + suits[c[1]], "card" + ("dh".includes(c[1]) ? " red" : "")));
}

async function api(method, path, body) {
  const headers = { "Content-Type": "application/json" };
  if (auth) headers.Authorization = "Bearer " + auth.token;
  const res = await fetch(path, { method, headers, body: body && JSON.stringify(body) });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && auth && path !== "/auth/login") signOut();
    const detail = data && data.detail;
    const text = Array.isArray(detail) ? detail.map((d) => d.msg).join("; ") : detail && detail.message;
    throw new Error(text || res.statusText);
  }
  return data;
}

const guard = (fn) => async (event) => {
  if (event) event.preventDefault();
  notice("");
  try { await fn(event); } catch (e) { notice(e.message); }
};

function show() {
  $("auth").hidden = !!auth;
  $("logout").hidden = !auth;
  $("who").textContent = auth ? auth.username : "";
  $("lobby").hidden = !auth || !!seat;
  $("table").hidden = !auth || !seat;
  $("host").hidden = !auth || !hosting;
  $("host-code").textContent = hosting || "";
}

function signOut() {
  auth = seat = hosting = null;
  ["auth", "seat", "hosting"].forEach(store.del);
  if (socket) socket.close();
  show();
}

function leftTable() {
  seat = view = null;
  store.del("seat");
  clearInterval(timer);
  show();
}

// ---- forms ----

$("auth-form").addEventListener("submit", guard(async (event) => {
  const { username, password } = Object.fromEntries(new FormData(event.target));
  if (event.submitter.value === "register") {
    await api("POST", "/auth/register", { username, password, player_type: "human" });
  }
  const res = await api("POST", "/auth/login", { username, password });
  if (res.player_type !== "human") throw new Error("That is a bot account.");
  auth = { token: res.token, username };
  store.set("auth", auth);
  event.target.reset();
  show();
}));

$("logout").addEventListener("click", guard(async () => {
  try { await api("POST", "/auth/logout"); } finally { signOut(); }
}));

$("create-form").addEventListener("submit", guard(async (event) => {
  const form = Object.fromEntries(new FormData(event.target));
  const config = Object.fromEntries(
    Object.entries(form).map(([k, v]) => [k, k === "variant" ? v : Number(v)]));
  const room = await api("POST", "/rooms", config);
  hosting = room.code;
  store.set("hosting", hosting);
  $("created").textContent = `Room code ${room.code}, password ${room.password}. Share both with players.`;
  $("created").hidden = false;
  $("join-form").code.value = room.code;
  $("join-form").password.value = room.password;
  show();
}));

$("join-form").addEventListener("submit", guard(async (event) => {
  const form = Object.fromEntries(new FormData(event.target));
  const code = form.code.toUpperCase();
  const body = { password: form.password };
  if (form.buy_in) body.buy_in = Number(form.buy_in);
  const res = await api("POST", `/rooms/${encodeURIComponent(code)}/join`, body);
  seat = { code, session_id: res.session_id, ws_url: res.ws_url };
  store.set("seat", seat);
  show();
  connect();
}));

$("start").addEventListener("click", guard(() => api("POST", `/rooms/${hosting}/start`)));
$("stop").addEventListener("click", guard(() => api("POST", `/rooms/${hosting}/stop`)));
$("sit").addEventListener("click", () => send({ type: view && view.sittingOut ? "sit_in" : "sit_out" }));
$("leave").addEventListener("click", guard(async () => {
  await api("POST", `/rooms/${seat.code}/leave`);
  if (!socket || socket.readyState !== WebSocket.OPEN) leftTable();
  else notice("Leaving after this hand.");
}));

$("load-hands").addEventListener("click", guard(async () => {
  const { hands } = await api("GET", `/rooms/${seat.code}/hands`);
  $("hands").replaceChildren(...hands.map((h) => {
    const item = el("li");
    const button = el("button", `Hand #${h.hand_no}`);
    button.addEventListener("click", guard(async () => {
      const hand = await api("GET", `/hands/${h.hand_id}`);
      $("hand-detail").textContent = hand.events.map(describe).filter(Boolean).join("\n");
      $("hand-detail").hidden = false;
    }));
    item.append(button);
    return item;
  }));
}));

// ---- socket ----

function send(message) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function connect() {
  const ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws");
  socket = ws;
  ws.onopen = () => send({ type: "hello", player_type: "human", session_id: seat.session_id });
  ws.onmessage = (event) => { if (ws === socket) receive(JSON.parse(event.data)); };
  ws.onclose = () => {
    if (ws !== socket || !seat) return;
    notice("Disconnected. Reconnecting…");
    setTimeout(() => { if (ws === socket && seat) connect(); }, 1500);
  };
}

const nameOf = (id) => (view && view.names[id]) || id;

function describe(m) {
  switch (m.type) {
    case "hand_started": return `— Hand #${m.hand_no} —`;
    case "cards_dealt": return `You were dealt ${m.cards.join(" ")}`;
    case "player_acted":
      return `${nameOf(m.player_id)} ${m.action}${m.action === "raise" ? " to " + m.street_total : ""}` +
        `${m.action === "call" ? " " + m.amount : ""}${m.all_in ? " (all-in)" : ""}${m.auto ? " (timeout)" : ""}`;
    case "board_revealed": return `${m.street}: ${m.board.join(" ")}`;
    case "showdown":
      return m.hands.map((h) => `${nameOf(h.player_id)} shows ${h.cards.join(" ")} (${h.rank.replaceAll("_", " ")})`).join("; ");
    case "hand_finished":
      return m.payouts.map((p) => `${nameOf(p.player_id)} wins ${p.amount}`).join("; ");
    case "player_busted": return `${nameOf(m.player_id)} is busted`;
    case "seat_update": return `${m.name}: ${m.change.replace("_", " ")}`;
    case "room_status": return m.running ? "Game started" : "Game stopped";
    default: return null;
  }
}

function log(text) {
  if (!text) return;
  $("log").append(el("li", text));
  while ($("log").children.length > 200) $("log").firstChild.remove();
  $("log").scrollTop = $("log").scrollHeight;
}

function applyStacks(stacks, pot) {
  view.pot = pot;
  for (const s of stacks) Object.assign(view.players[s.player_id] || {}, s);
}

function receive(m) {
  if (m.type === "error") {
    notice(m.message);
    if (m.code === "invalid_session") leftTable();
    return;
  }
  if (m.type === "welcome") {
    notice("");
    view = {
      me: m.player_id, config: m.config, running: m.running, players: {}, names: {},
      board: [], pot: 0, mine: [], turn: null, acting: null, result: "",
      spectator: m.seat === null, sittingOut: false,
    };
    for (const p of m.players) {
      view.players[p.player_id] = { ...p };
      view.names[p.player_id] = p.name;
      if (p.player_id === view.me) view.sittingOut = p.sitting_out;
    }
    for (const row of m.leaderboard) view.names[row.player_id] = row.name;
    if (m.hand) {
      view.board = m.hand.board;
      view.mine = m.hand.hole_cards || [];
      view.acting = m.hand.to_act;
      view.dealer = m.hand.dealer_seat;
      applyStacks(m.hand.stacks, m.hand.pot);
    }
    board(m.leaderboard);
    return render();
  }
  if (!view) return;
  log(describe(m));
  switch (m.type) {
    case "seat_update":
      view.names[m.player_id] = m.name;
      if (m.player_id === view.me) {
        if (m.change === "left") return leftTable();
        view.sittingOut = m.sitting_out;
        if (m.seat !== null) view.spectator = false;
      }
      if (m.change === "left") delete view.players[m.player_id];
      else view.players[m.player_id] = { ...view.players[m.player_id], ...m };
      break;
    case "room_status": view.running = m.running; break;
    case "hand_started":
      for (const p of m.players) view.names[p.player_id] = p.name;
      for (const p of Object.values(view.players)) { p.bet = 0; p.folded = false; p.all_in = false; p.inHand = false; }
      for (const s of m.stacks) if (view.players[s.player_id]) view.players[s.player_id].inHand = true;
      Object.assign(view, { board: [], mine: [], result: "", turn: null, acting: null, dealer: m.dealer_seat });
      applyStacks(m.stacks, m.pot);
      break;
    case "cards_dealt": view.mine = m.cards; break;
    case "your_turn": view.turn = { ...m, ends: Date.now() + m.deadline_ms }; view.acting = m.seat; break;
    case "player_acted":
      if (m.player_id === view.me) view.turn = null;
      view.acting = null;
      applyStacks(m.stacks, m.pot);
      break;
    case "board_revealed": view.board = m.board; applyStacks(m.stacks, m.pot); break;
    case "showdown": view.result = describe(m); break;
    case "hand_finished":
      view.turn = view.acting = null;
      view.result = [view.result, describe(m)].filter(Boolean).join(" · ");
      for (const c of m.chips) Object.assign(view.players[c.player_id] || {}, { stack: c.stack, bet: 0 });
      break;
    case "player_busted":
      if (view.players[m.player_id]) view.players[m.player_id].seat = null;
      if (m.player_id === view.me) { view.spectator = true; view.mine = []; }
      break;
    case "leaderboard": board(m.standings); break;
  }
  render();
}

function board(rows) {
  $("leaderboard").replaceChildren(...rows.map((r) => {
    const tr = el("tr");
    tr.append(el("td", r.name + (r.busted ? " (busted)" : "")), el("td", r.stack), el("td", (r.net > 0 ? "+" : "") + r.net));
    return tr;
  }));
}

function render() {
  const c = view.config;
  $("room-info").textContent =
    `Room ${seat.code} · ${c.variant === "nl" ? "No-Limit" : "Limit"} ${c.sb}/${c.bb}` +
    `${view.running ? "" : " · waiting for host"}${view.spectator ? " · spectating" : ""}`;
  $("sit").hidden = view.spectator;
  $("sit").textContent = view.sittingOut ? "Sit in" : "Sit out";

  const seated = Object.values(view.players).filter((p) => p.seat !== null);
  $("seats").replaceChildren(...Array.from({ length: c.seats }, (_, n) => {
    const p = seated.find((x) => x.seat === n);
    if (!p) return el("div", `Seat ${n + 1}: empty`, "seat empty");
    const box = el("div", undefined,
      "seat" + (view.acting === n ? " acting" : "") + (p.folded ? " folded" : ""));
    box.append(
      el("strong", p.name + (p.player_id === view.me ? " (you)" : "") + (view.dealer === n ? " Ⓓ" : "")),
      el("div", `${p.stack} chips` + (p.bet ? ` · bet ${p.bet}` : "")),
      el("div", [p.player_type, p.sitting_out && "sitting out", p.all_in && "all-in",
        p.connected === false && "away"].filter(Boolean).join(" · ")));
    return box;
  }));

  $("board").replaceChildren(...cards(view.board));
  $("mine").replaceChildren(...cards(view.mine));
  $("pot").textContent = view.pot ? `Pot ${view.pot}` : "";
  $("status").textContent = view.result;
  renderActions();
}

function renderActions() {
  clearInterval(timer);
  const turn = view.turn;
  if (!turn) return $("actions").replaceChildren();
  const act = (action, amount) => {
    send({ type: "action", turn_id: turn.turn_id, action, amount });
    view.turn = null;
    renderActions();
  };
  const nodes = [];
  for (const a of turn.legal_actions) {
    if (a.action === "raise") {
      const input = el("input");
      Object.assign(input, { type: "number", min: a.min, max: a.max, value: a.min });
      const button = el("button", "Raise to");
      button.addEventListener("click", () => act("raise", Number(input.value)));
      nodes.push(button, input);
    } else {
      const button = el("button", a.action === "call" ? `Call ${a.amount}` : a.action);
      button.addEventListener("click", () => act(a.action));
      nodes.push(button);
    }
  }
  const clock = el("span");
  const tick = () => { clock.textContent = `${Math.max(0, Math.ceil((turn.ends - Date.now()) / 1000))}s`; };
  tick();
  timer = setInterval(tick, 250);
  $("actions").replaceChildren(...nodes, clock);
}

show();
if (auth && seat) connect();
