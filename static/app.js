const $ = (id) => document.getElementById(id);
const SCREENS = ["home", "code-form", "name-form", "lobby", "setup", "waiting"];

// sessionStorage è separato per scheda: si possono simulare più giocatori
// aprendo più schede, e ricaricando la pagina si rientra nella partita.
let session = JSON.parse(sessionStorage.getItem("session") || "null"); // {code, token, joined}
let ws = null;
let retryTimer = null;

function saveSession(value) {
  session = value;
  if (value) sessionStorage.setItem("session", JSON.stringify(value));
  else sessionStorage.removeItem("session");
}

function show(screen, message = "") {
  for (const id of SCREENS) $(id).hidden = id !== screen;
  document.body.classList.toggle("at-home", screen === "home");
  $("message").textContent = message;
  document.querySelector(`#${screen} input`)?.focus();
}

function goHome(message) {
  saveSession(null);
  clearTimeout(retryTimer);
  const old = ws;
  ws = null;
  old?.close();
  show("home", message);
}

function askName(created) {
  $("code-hint").textContent = created ? "Stanza creata! Codice da condividere:" : "Stai entrando nella stanza";
  showCode(session.code);
  show("name-form");
}

function showCode(code) {
  for (const el of document.querySelectorAll(".room-code")) el.textContent = code;
}

async function api(path, options) {
  let res;
  try {
    res = await fetch(path, options);
  } catch {
    throw new Error("Impossibile contattare il server.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Qualcosa è andato storto.");
  return data;
}

// Esegue un'azione tenendo disabilitato il pulsante, per evitare doppi clic
async function withButton(button, action) {
  button.disabled = true;
  $("message").textContent = "";
  try {
    await action();
  } catch (err) {
    $("message").textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

function connect(name) {
  clearTimeout(retryTimer);
  const old = ws;
  const socket = (ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`));
  old?.close();

  socket.onopen = () =>
    socket.send(JSON.stringify({ type: "join", code: session.code, token: session.token, name }));

  socket.onmessage = (event) => {
    if (socket !== ws) return;
    const msg = JSON.parse(event.data);
    if (msg.type === "joined") {
      saveSession({ ...session, token: msg.token, joined: true });
      $("message").textContent = "";
    } else if (msg.type === "state") {
      render(msg);
    } else if (msg.type === "error") {
      if (session.joined) goHome(msg.message);
      else $("message").textContent = msg.message;
    }
  };

  socket.onclose = (event) => {
    if (socket !== ws) return;
    ws = null;
    if (event.code === 4000) {
      goHome("Partita aperta in un'altra scheda.");
    } else if (session?.joined) {
      $("message").textContent = "Connessione persa, riprovo…";
      retryTimer = setTimeout(connect, 2000);
    } else {
      $("message").textContent = "Impossibile contattare il server.";
    }
  };
}

function render(state) {
  const isHost = state.players.some((p) => p.me && p.host);
  renderLobby(state);
  $("open-setup").hidden = !isHost;

  const screen = state.phase === "lobby" ? "lobby" : isHost ? "setup" : "waiting";
  const entering = $(screen).hidden;
  if (screen === "setup") renderSetup(state, entering);
  if (entering) show(screen);
}

let setup = { traitors: 1, players: 0 }; // ultimi valori confermati dal server

function renderSetup(state, entering) {
  setup = { traitors: state.traitors, players: state.players.length };
  $("total").textContent = `/ ${setup.players}`;
  // non tocca la casella mentre l'host ci sta scrivendo
  if (entering || document.activeElement !== $("traitors")) $("traitors").value = setup.traitors;
  checkTraitors();
}

// Mostra l'eventuale errore e restituisce il numero scritto, o null se non è valido
function checkTraitors() {
  const text = $("traitors").value.trim();
  const value = /^\d+$/.test(text) ? Number(text) : 0;
  const max = setup.players - 1; // deve restare almeno un leale
  let error = "";
  if (max < 1) error = "Servono almeno 2 giocatori.";
  else if (value < 1 || value > max) error = max === 1 ? "Con 2 giocatori il traditore può essere solo 1." : `Scegli un numero da 1 a ${max}.`;
  $("traitors-error").textContent = error;
  return error ? null : value;
}

function send(message) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function renderLobby(state) {
  showCode(state.code);
  const n = state.players.length;
  $("count").textContent = `${n} ${n === 1 ? "Giocatore" : "Giocatori"}`;
  $("players").replaceChildren(
    ...state.players.map((p) => {
      const li = document.createElement("li");
      const tags = [p.me && "tu", p.host && "host"].filter(Boolean);
      li.textContent = p.name + (tags.length ? ` (${tags.join(", ")})` : "");
      return li;
    })
  );
}

$("create").onclick = (e) =>
  withButton(e.target, async () => {
    saveSession(await api("/api/rooms", { method: "POST" }));
    askName(true);
  });

$("go-join").onclick = () => show("code-form");

$("code-form").onsubmit = (e) => {
  e.preventDefault();
  withButton(e.submitter, async () => {
    const code = $("code").value.trim();
    if (!code) throw new Error("Inserisci il codice.");
    saveSession(await api(`/api/rooms/${encodeURIComponent(code)}`));
    askName(false);
  });
};

$("name-form").onsubmit = (e) => {
  e.preventDefault();
  $("message").textContent = "";
  connect($("name").value);
};

for (const button of document.querySelectorAll(".back")) button.onclick = () => goHome();

for (const button of document.querySelectorAll(".leave")) {
  button.onclick = () => {
    send({ type: "leave" });
    goHome();
  };
}

$("open-setup").onclick = () => send({ type: "open_setup" });
$("close-setup").onclick = () => send({ type: "close_setup" });

$("traitors").oninput = () => {
  const value = checkTraitors();
  if (value !== null) send({ type: "set_traitors", traitors: value });
};
// Uscendo dalla casella con un numero non valido, torna l'ultimo valido
$("traitors").onblur = () => {
  if (checkTraitors() === null) {
    $("traitors").value = setup.traitors;
    checkTraitors();
  }
};

if (session?.joined) connect();
else if (session) askName(Boolean(session.token));
