const $ = (id) => document.getElementById(id);
const SCREENS = [
  "home",
  "code-form",
  "name-form",
  "lobby",
  "setup",
  "waiting",
  "tasks-phase",
  "night",
  "killing",
  "voting",
  "results",
];

// sessionStorage permette di testare più giocatori in più schede sullo stesso PC,
// mentre localStorage offre il pulsante "Rientra in partita" se su smartphone si chiude il browser.
let session = JSON.parse(sessionStorage.getItem("session") || "null"); // {code, token, name, joined}
let ws = null;
let retryTimer = null;
let clockTimer = null;

let latestState = null;
let clockSkewSec = 0; // differenza server_now - client_now
let nightView = "default"; // "offer" | "tasks" | "kill" | "allies" | "role" | "loyal_mission" | "notes" | "guests" | "cover" | "host"
let lastPhase = null;
let lastRole = null;
let selectedVotes = new Set();
let pendingKickPid = null;
let pendingKickTimer = null;
let pendingEndGame = false;
let pendingEndGameTimer = null;
const openReportDrawers = new Set(); // task_id con tendina report aperta (Traditore)
const openRecapDrawers = new Set(); // "pid_taskId" con tendina report aperta (Risultati)
const reportDrafts = new Map(); // task_id -> testo corrente
const reportTimers = new Map(); // task_id -> timeout id
let loyalReportDraft = "";
let loyalReportTimer = null;
let lastLoyalMissionId = null;

function flushPendingReports() {
  for (const [taskId, timerId] of reportTimers.entries()) {
    clearTimeout(timerId);
    reportTimers.delete(taskId);
    if (reportDrafts.has(taskId)) {
      send({ type: "set_task_report", task_id: taskId, report: reportDrafts.get(taskId) });
    }
  }
  if (loyalReportTimer !== null) {
    clearTimeout(loyalReportTimer);
    loyalReportTimer = null;
    send({ type: "set_loyal_mission_report", report: loyalReportDraft });
  }
}

function scheduleLoyalReportSave(text, statusEl) {
  loyalReportDraft = text;
  if (statusEl) statusEl.textContent = "Salvataggio…";
  if (loyalReportTimer !== null) clearTimeout(loyalReportTimer);
  loyalReportTimer = setTimeout(() => {
    loyalReportTimer = null;
    send({ type: "set_loyal_mission_report", report: text });
  }, 250);
}

function scheduleReportSave(taskId, text, statusEl) {
  reportDrafts.set(taskId, text);
  if (statusEl) statusEl.textContent = "Salvataggio…";
  if (reportTimers.has(taskId)) {
    clearTimeout(reportTimers.get(taskId));
  }
  const tid = setTimeout(() => {
    reportTimers.delete(taskId);
    send({ type: "set_task_report", task_id: taskId, report: text });
  }, 250);
  reportTimers.set(taskId, tid);
}

function createKickButton(player, rerender) {
  const armed = pendingKickPid === player.pid;
  const kick = document.createElement("button");
  kick.type = "button";
  kick.className = "kick-btn" + (armed ? " armed" : "");
  kick.title = armed ? `Clicca per confermare l'espulsione di ${player.name}` : `Espelli ${player.name}`;
  kick.textContent = armed ? "Conferma?" : "Espelli";
  kick.onclick = (e) => {
    e.stopPropagation();
    if (pendingKickPid === player.pid) {
      clearTimeout(pendingKickTimer);
      pendingKickPid = null;
      send({ type: "kick_player", pid: player.pid });
      return;
    }
    pendingKickPid = player.pid;
    clearTimeout(pendingKickTimer);
    pendingKickTimer = setTimeout(() => {
      pendingKickPid = null;
      rerender();
    }, 3500);
    rerender();
  };
  return kick;
}

function saveSession(value) {
  session = value;
  if (value) {
    sessionStorage.setItem("session", JSON.stringify(value));
    if (value.joined && value.code && value.token) {
      localStorage.setItem("last_party_session", JSON.stringify(value));
    }
  } else {
    sessionStorage.removeItem("session");
  }
  updateRejoinButton();
}

function clearSavedBackupIfMatches(code) {
  try {
    const saved = JSON.parse(localStorage.getItem("last_party_session") || "null");
    if (!code || saved?.code === code) {
      localStorage.removeItem("last_party_session");
    }
  } catch {
    localStorage.removeItem("last_party_session");
  }
  updateRejoinButton();
}

function updateRejoinButton() {
  const btn = $("rejoin-btn");
  if (!btn) return;
  try {
    const saved = JSON.parse(localStorage.getItem("last_party_session") || "null");
    if (!session?.joined && saved?.code && saved?.token) {
      if (saved.isHost) {
        btn.textContent = `Rientra come Host (${saved.code})`;
      } else {
        const labelName = saved.name ? `${saved.name} · ` : "";
        btn.textContent = `Rientra in partita (${labelName}${saved.code})`;
      }
      btn.hidden = false;
      btn.onclick = () => {
        saveSession(saved);
        connect(saved.name);
      };
      return;
    }
  } catch {
    // ignora JSON corrotto
  }
  btn.hidden = true;
}

function setBodyTheme({ atHome = false, traitorOffer = false, cover = false, hasHud = false }) {
  document.body.classList.toggle("at-home", atHome);
  document.body.classList.toggle("traitor-offer-bg", traitorOffer);
  document.body.classList.toggle("cover-mode", cover);
  document.body.classList.toggle("has-hud", hasHud);
  $("hud").hidden = !hasHud;
}

function show(screen, message = "") {
  for (const id of SCREENS) $(id).hidden = id !== screen;
  $(screen)?.querySelector(".parchment-scroll")?.scrollTo(0, 0);
  if (screen === "home" || screen === "code-form" || screen === "name-form") {
    setBodyTheme({ atHome: screen === "home" });
  }
  $("message").textContent = message;
  if (screen === "code-form" || screen === "name-form") {
    document.querySelector(`#${screen} input`)?.focus();
  }
}

function goHome(message = "", wipeBackup = false) {
  const oldCode = session?.code;
  saveSession(null);
  if (wipeBackup) clearSavedBackupIfMatches(oldCode);
  latestState = null;
  lastPhase = null;
  lastRole = null;
  pendingKickPid = null;
  clearTimeout(pendingKickTimer);
  pendingEndGame = false;
  clearTimeout(pendingEndGameTimer);
  for (const timerId of reportTimers.values()) clearTimeout(timerId);
  reportTimers.clear();
  reportDrafts.clear();
  if (loyalReportTimer !== null) clearTimeout(loyalReportTimer);
  loyalReportTimer = null;
  loyalReportDraft = "";
  lastLoyalMissionId = null;
  openReportDrawers.clear();
  openRecapDrawers.clear();
  clearTimeout(retryTimer);
  const old = ws;
  ws = null;
  old?.close();
  closeDropdown();
  show("home", message);
}

function askName() {
  $("code-hint").textContent = "Stai entrando nella stanza";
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

function send(message) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function connect(name) {
  clearTimeout(retryTimer);
  const old = ws;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const socket = (ws = new WebSocket(`${proto}://${location.host}/ws`));
  old?.close();

  socket.onopen = () =>
    socket.send(
      JSON.stringify({
        type: "join",
        code: session.code,
        token: session.token,
        name: name || session.name || "",
      })
    );

  socket.onmessage = (event) => {
    if (socket !== ws) return;
    const msg = JSON.parse(event.data);
    if (msg.type === "joined") {
      saveSession({
        ...session,
        token: msg.token,
        name: msg.name || name || session.name,
        isHost: Boolean(msg.is_host),
        joined: true,
      });
      $("message").textContent = "";
    } else if (msg.type === "state") {
      render(msg);
    } else if (msg.type === "report_saved") {
      if (latestState?.my_tasks) {
        const found = latestState.my_tasks.find((t) => t.id === msg.task_id);
        if (found) found.report = msg.report;
      }
      if (!reportTimers.has(msg.task_id)) {
        reportDrafts.set(msg.task_id, msg.report);
        const statusEl = document.querySelector(`[data-report-status="${msg.task_id}"]`);
        if (statusEl) {
          statusEl.textContent = msg.report ? "✓ Salvato" : "Da compilare";
        }
        const arrowBtn = document.querySelector(`[data-report-toggle="${msg.task_id}"]`);
        if (arrowBtn) {
          arrowBtn.classList.toggle("has-report", Boolean(msg.report));
        }
      }
    } else if (msg.type === "loyal_report_saved") {
      if (latestState?.loyal_mission && latestState.loyal_mission.id === msg.mission_id) {
        latestState.loyal_mission.report = msg.report;
      }
      if (loyalReportTimer === null) {
        loyalReportDraft = msg.report;
        const statusEl = document.querySelector("[data-loyal-report-status]");
        if (statusEl) {
          statusEl.textContent = msg.report ? "✓ Salvato" : "Opzionale / da compilare";
        }
      }
    } else if (msg.type === "action_error") {
      $("message").textContent = msg.message;
    } else if (msg.type === "error") {
      if (session?.joined) goHome(msg.message, true);
      else $("message").textContent = msg.message;
    }
  };

  socket.onclose = (event) => {
    if (socket !== ws) return;
    ws = null;
    if (event.code === 4000) {
      goHome("Partita aperta in un'altra scheda.");
    } else if (event.code === 4001) {
      goHome("Sei stato espulso dalla stanza dall'host.", true);
    } else if (event.code === 4002) {
      goHome("L'host ha chiuso la stanza.", true);
    } else if (event.code === 4003) {
      goHome("L'host ha terminato la partita.", true);
    } else if (session?.joined) {
      $("message").textContent = "Connessione persa, riconnessione in corso…";
      retryTimer = setTimeout(() => connect(session?.name), 2000);
    } else {
      $("message").textContent = "Impossibile contattare il server.";
    }
  };
}

/* === Gestione Countdown & HUD Menu a tendina === */

function formatCountdown(deadlineTs) {
  if (!deadlineTs) return "Voto 01:00";
  const nowServer = Date.now() / 1000 + clockSkewSec;
  const diff = Math.max(0, Math.floor(deadlineTs - nowServer));
  const hrs = Math.floor(diff / 3600);
  const mins = Math.floor((diff % 3600) / 60);
  const secs = diff % 60;
  const hhmm = latestState?.vote_time || "01:00";
  if (hrs > 0) {
    return `⏳ Voto ${hhmm} (-${hrs}h ${String(mins).padStart(2, "0")}m)`;
  }
  return `⏳ Voto ${hhmm} (-${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")})`;
}

function formatDurationMMSS(deadlineTs) {
  if (!deadlineTs) return "00:00";
  const nowServer = Date.now() / 1000 + clockSkewSec;
  const diff = Math.max(0, Math.floor(deadlineTs - nowServer));
  const mins = Math.floor(diff / 60);
  const secs = diff % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatMinutesLabel(mins) {
  const m = Number(mins) || 60;
  if (m === 60) return "1 ora";
  if (m === 30) return "30 min";
  return `${m} min`;
}

function updateHudClock() {
  if (!latestState) return;
  if (latestState.phase === "lobby") {
    $("hud-timer").textContent = `🖥️ Stanza ${latestState.code} · Lobby`;
  } else if (latestState.phase === "setup") {
    $("hud-timer").textContent = `⚙️ Stanza ${latestState.code} · Setup`;
  } else if (latestState.phase === "tasks") {
    $("hud-timer").textContent = `📝 Task (${latestState.ready_count || 0}/${latestState.players.length} pronti)`;
  } else if (latestState.phase === "night") {
    $("hud-timer").textContent = formatCountdown(latestState.voting_deadline_ts);
    const lmTimer = document.querySelector("[data-loyal-mission-timer]");
    if (lmTimer && latestState.loyal_mission?.expires_at) {
      lmTimer.textContent = `⏳ Tempo rimasto: ${formatDurationMMSS(latestState.loyal_mission.expires_at)}`;
    }
    const hostLmTimer = document.querySelector("[data-host-loyal-timer]");
    if (hostLmTimer && latestState.loyal_mission_expires_at) {
      const freq = formatMinutesLabel(latestState.loyal_mission_minutes);
      hostLmTimer.textContent = `⚡🛡️ Prossima task Leale (${freq}) tra ${formatDurationMMSS(latestState.loyal_mission_expires_at)}`;
    }
  } else if (latestState.phase === "killing") {
    $("hud-timer").textContent = `💀 Fase Kill (-${formatDurationMMSS(latestState.killing_deadline_ts)})`;
  } else if (latestState.phase === "voting") {
    const aliveTotal = latestState.alive_voters_count ?? latestState.players.length;
    $("hud-timer").textContent = `🔔 Votazioni (${latestState.voted_count || 0}/${aliveTotal})`;
  } else if (latestState.phase === "results") {
    $("hud-timer").textContent = `🏆 Risultati · Stanza ${latestState.code}`;
  }
}

function closeDropdown() {
  pendingEndGame = false;
  clearTimeout(pendingEndGameTimer);
  $("menu-dropdown").hidden = true;
  $("menu-toggle").setAttribute("aria-expanded", "false");
}

function toggleDropdown() {
  const dd = $("menu-dropdown");
  const willOpen = dd.hidden;
  dd.hidden = !willOpen;
  $("menu-toggle").setAttribute("aria-expanded", String(willOpen));
}

$("menu-toggle").onclick = (e) => {
  e.stopPropagation();
  toggleDropdown();
};

document.addEventListener("click", (e) => {
  if (!$("menu-dropdown").hidden && !$("menu-wrap").contains(e.target)) {
    closeDropdown();
  }
});

function buildMenuItems(state, isHost) {
  const dd = $("menu-dropdown");
  dd.replaceChildren();

  if (isHost) {
    $("menu-label").textContent = "Menu Host";
    const hostItems = [];
    if (state.phase === "lobby" || state.phase === "setup") {
      hostItems.push({
        label: "👥 Lobby Invitati",
        badge: `${state.players.length}`,
        active: state.phase === "lobby",
        action: () => {
          if (state.phase === "setup") send({ type: "close_setup" });
        },
      });
      hostItems.push({
        label: "⚙️ Setup Partita",
        active: state.phase === "setup",
        action: () => {
          if (state.phase === "lobby") send({ type: "open_setup" });
        },
      });
    } else if (state.phase === "night") {
      hostItems.push({
        label: "⚙️ Controlli Host",
        active: nightView === "host",
        action: () => {
          nightView = "host";
          renderNight(latestState);
        },
      });
      hostItems.push({
        label: "👥 Invitati",
        badge: `${state.players.length}`,
        active: nightView === "guests",
        action: () => {
          nightView = "guests";
          renderNight(latestState);
        },
      });
    } else if (state.phase === "results") {
      hostItems.push({
        label: "🔄 Nuova partita nella stanza",
        action: () => send({ type: "play_again" }),
      });
    }

    for (const item of hostItems) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "menu-item" + (item.active ? " active" : "");
      const span = document.createElement("span");
      span.textContent = item.label;
      btn.appendChild(span);
      if (item.badge) {
        const b = document.createElement("span");
        b.className = "badge";
        b.textContent = item.badge;
        btn.appendChild(b);
      }
      btn.onclick = () => {
        closeDropdown();
        item.action();
      };
      dd.appendChild(btn);
    }

    if (hostItems.length > 0) {
      const div = document.createElement("div");
      div.className = "menu-divider";
      dd.appendChild(div);
    }

    const endBtn = document.createElement("button");
    endBtn.type = "button";
    endBtn.className = "menu-item danger" + (pendingEndGame ? " armed" : "");
    const endSpan = document.createElement("span");
    endSpan.textContent = pendingEndGame ? "⚠️ Conferma Termina Partita" : "🛑 Termina partita";
    endBtn.appendChild(endSpan);
    endBtn.onclick = (e) => {
      e.stopPropagation();
      if (pendingEndGame) {
        clearTimeout(pendingEndGameTimer);
        pendingEndGame = false;
        send({ type: "end_game" });
        closeDropdown();
        goHome("Partita terminata.", true);
        return;
      }
      pendingEndGame = true;
      clearTimeout(pendingEndGameTimer);
      pendingEndGameTimer = setTimeout(() => {
        pendingEndGame = false;
        if (latestState) buildMenuItems(latestState, true);
      }, 4000);
      buildMenuItems(state, true);
    };
    dd.appendChild(endBtn);
    return;
  }

  const isTraitor = state.role === "traitor";
  const isCover = nightView === "cover";

  // Etichetta del bottone menu: in modalità copertura non rivela contatori task!
  const hasLoyalMission = !isTraitor && Boolean(state.loyal_mission);
  if (isCover) {
    $("menu-label").textContent = "Menu";
  } else if (isTraitor) {
    const tasks = state.my_tasks || [];
    const done = tasks.filter((t) => t.done).length;
    $("menu-label").textContent = state.can_kill
      ? `Menu (${done}/${tasks.length} · 💀)`
      : `Menu (${done}/${tasks.length})`;
  } else if (hasLoyalMission) {
    const isShield = state.loyal_mission.reward === "shield";
    if (state.loyal_mission.done) {
      $("menu-label").textContent = isShield ? "Menu (🛡️ Scudo)" : "Menu (⚡ 2x)";
    } else {
      $("menu-label").textContent = isShield ? "Menu (🛡️ Task)" : "Menu (⚡ Task)";
    }
  } else if (state.my_double_vote && state.my_has_shield) {
    $("menu-label").textContent = "Menu (⚡2x · 🛡️)";
  } else if (state.my_has_shield) {
    $("menu-label").textContent = "Menu (🛡️ Scudo)";
  } else if (state.my_double_vote) {
    $("menu-label").textContent = "Menu (⚡ 2x)";
  } else {
    $("menu-label").textContent = "Menu Partita";
  }

  const items = [];
  if (isTraitor) {
    const tasks = state.my_tasks || [];
    const done = tasks.filter((t) => t.done).length;
    const alliesCount = (state.fellow_traitors || []).length + (state.pending_traitors_count || 0);
    items.push({ id: "tasks", label: "📜 Le mie Task", badge: `${done}/${tasks.length}` });
    if (state.can_kill) {
      items.push({
        id: "kill",
        label: "💀 Kill un Leale",
        badge: state.my_kill_target_pid ? "🎯" : "1x",
      });
    }
    items.push({ id: "allies", label: "🗡️ Altri Traditori", badge: `${alliesCount}` });
    items.push({ id: "role", label: "🎭 Il mio Ruolo" });
    items.push({ id: "guests", label: "👥 Invitati", badge: `${state.players.length}` });
  } else {
    if (hasLoyalMission) {
      const isShield = state.loyal_mission.reward === "shield";
      const dur = state.loyal_mission.duration_minutes || state.loyal_mission_minutes || 60;
      items.push({
        id: "loyal_mission",
        label: isShield ? "🛡️ Missione Scudo" : "⚡ Missione Voto 2x",
        badge: state.loyal_mission.done ? (isShield ? "✓ 🛡️" : "✓ 2x") : `${dur}m`,
      });
    }
    items.push({ id: "role", label: "🏮 Il mio Ruolo" });
    items.push({ id: "notes", label: "📓 Taccuino Sospetti" });
    items.push({ id: "guests", label: "👥 Invitati", badge: `${state.players.length}` });
  }

  items.push({ divider: true });
  items.push({
    id: "cover",
    label: isCover ? "👁️ Mostra di nuovo ruolo" : "👁️ Copri ruolo (Tavolo)",
  });

  for (const item of items) {
    if (item.divider) {
      const div = document.createElement("div");
      div.className = "menu-divider";
      dd.appendChild(div);
      continue;
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "menu-item" + (nightView === item.id ? " active" : "");
    const span = document.createElement("span");
    span.textContent = item.label;
    btn.appendChild(span);
    if (item.badge) {
      const b = document.createElement("span");
      b.className = "badge";
      b.textContent = item.badge;
      btn.appendChild(b);
    }
    btn.onclick = () => {
      flushPendingReports();
      if (item.id === "cover" && nightView === "cover") {
        nightView = isTraitor ? "tasks" : "role";
      } else {
        nightView = item.id;
      }
      closeDropdown();
      renderNight(latestState);
    };
    dd.appendChild(btn);
  }
}

/* === Rendering generale dello stato === */

function render(state) {
  latestState = state;
  if (typeof state.server_now === "number") {
    clockSkewSec = state.server_now - Date.now() / 1000;
  }

  const isHost = Boolean(state.is_host);

  if (state.phase !== lastPhase) {
    flushPendingReports();
    if (state.phase === "lobby" || state.phase === "tasks") {
      openReportDrawers.clear();
      openRecapDrawers.clear();
    }
    if (state.phase === "night") {
      if (isHost) nightView = "host";
      else if (state.role === "traitor_offer" || state.traitor_offer) nightView = "offer";
      else if (state.role === "traitor") nightView = "tasks";
      else nightView = "role";
      lastRole = state.role;
    } else {
      lastRole = null;
    }
    if (state.phase === "voting") {
      selectedVotes = new Set(state.my_votes || []);
    }
    if (state.phase === "tasks" && !isHost) {
      populateTaskInputs(state.my_submitted_tasks || []);
    }
    closeDropdown();
    lastPhase = state.phase;
  } else if (state.phase === "night" && !isHost && state.role !== lastRole) {
    flushPendingReports();
    closeDropdown();
    if (state.role === "traitor_offer" || state.traitor_offer) {
      nightView = "offer";
    } else if (state.role === "traitor") {
      nightView = "tasks";
    } else {
      nightView = "role";
    }
    lastRole = state.role;
    $("night")?.querySelector(".parchment-scroll")?.scrollTo(0, 0);
  }

  if (state.phase === "lobby" || state.phase === "setup") {
    setBodyTheme({ atHome: false, hasHud: isHost });
    $("menu-wrap").hidden = !isHost;
    if (isHost) {
      updateHudClock();
      buildMenuItems(state, true);
    }
    renderLobby(state, isHost);
    const screen = state.phase === "lobby" ? "lobby" : isHost ? "setup" : "waiting";
    const entering = $(screen).hidden;
    if (screen === "setup") renderSetup(state, entering);
    if (entering) show(screen);
    return;
  }

  if (state.phase === "tasks") {
    setBodyTheme({ atHome: false, hasHud: isHost });
    $("menu-wrap").hidden = !isHost;
    if (isHost) {
      updateHudClock();
      buildMenuItems(state, true);
    }
    renderTasksPhase(state, isHost);
    if ($("tasks-phase").hidden) show("tasks-phase");
    return;
  }

  if (state.phase === "night") {
    renderNight(state);
    if ($("night").hidden) show("night");
    return;
  }

  if (state.phase === "killing") {
    setBodyTheme({ atHome: false, hasHud: true });
    $("menu-wrap").hidden = !isHost;
    updateHudClock();
    if (isHost) buildMenuItems(state, true);
    renderKilling(state, isHost);
    if ($("killing").hidden) show("killing");
    return;
  }

  if (state.phase === "voting") {
    setBodyTheme({ atHome: false, hasHud: true });
    $("menu-wrap").hidden = !isHost;
    updateHudClock();
    if (isHost) buildMenuItems(state, true);
    renderVoting(state, isHost);
    if ($("voting").hidden) show("voting");
    return;
  }

  if (state.phase === "results") {
    setBodyTheme({ atHome: false, hasHud: isHost });
    $("menu-wrap").hidden = !isHost;
    if (isHost) {
      updateHudClock();
      buildMenuItems(state, true);
    }
    renderResults(state, isHost);
    if ($("results").hidden) show("results");
  }
}

/* === 1. Lobby & Setup === */

let setup = { traitors: 1, tasksPerTraitor: 3, voteTime: "01:00", loyalMinutes: 60, players: 0 };

function renderLobby(state, isHost) {
  showCode(state.code);
  $("lobby-host-badge").hidden = !isHost;
  $("lobby-leave-btn").textContent = isHost ? "Chiudi stanza" : "Esci dalla stanza";

  const n = state.players.length;
  $("count").textContent = `${n} ${n === 1 ? "Invitato" : "Invitati"}`;
  $("lobby-settings-summary").textContent =
    `${state.traitors_count} ${state.traitors_count === 1 ? "traditore" : "traditori"} · ` +
    `${state.tasks_per_traitor} task · bonus Leali ${formatMinutesLabel(state.loyal_mission_minutes)} · voto ${state.vote_time}`;

  if (n === 0) {
    const emptyLi = document.createElement("li");
    const emptySpan = document.createElement("span");
    emptySpan.className = "small-note";
    emptySpan.textContent = "In attesa che gli invitati entrino col codice…";
    emptyLi.appendChild(emptySpan);
    $("players").replaceChildren(emptyLi);
  } else {
    $("players").replaceChildren(
      ...state.players.map((p) => {
        const li = document.createElement("li");
        const span = document.createElement("span");
        span.className = "player-row-name";
        span.textContent = p.name + (p.me ? " (tu)" : "");
        if (!p.online) {
          const off = document.createElement("span");
          off.className = "offline-tag";
          off.textContent = " · standby";
          span.appendChild(off);
        }
        li.appendChild(span);

        if (isHost) {
          li.appendChild(createKickButton(p, () => renderLobby(latestState, true)));
        }
        return li;
      })
    );
  }

  $("open-setup").hidden = !isHost;
  $("start-from-lobby").hidden = !isHost;
  $("start-from-lobby").disabled = n < 2;
}

function renderSetup(state, entering) {
  setup = {
    traitors: state.traitors ?? state.traitors_count,
    tasksPerTraitor: state.tasks_per_traitor,
    voteTime: state.vote_time,
    loyalMinutes: state.loyal_mission_minutes || 60,
    players: state.players.length,
  };
  $("total").textContent = `/ ${setup.players}`;
  if (entering || document.activeElement !== $("traitors")) {
    $("traitors").value = setup.traitors;
  }
  if (entering || document.activeElement !== $("tasks-per-traitor")) {
    $("tasks-per-traitor").value = setup.tasksPerTraitor;
  }
  if (entering || document.activeElement !== $("vote-time")) {
    $("vote-time").value = setup.voteTime;
  }
  if (entering || document.activeElement !== $("loyal-mission-mins")) {
    $("loyal-mission-mins").value = setup.loyalMinutes;
  }
  for (const chip of document.querySelectorAll("[data-loyal-preset]")) {
    chip.classList.toggle("active", Number(chip.dataset.loyalPreset) === setup.loyalMinutes);
  }
  $("start-from-setup").disabled = setup.players < 2;
  checkTraitors();
}

function checkTraitors() {
  const text = $("traitors").value.trim();
  const value = /^\d+$/.test(text) ? Number(text) : 0;
  const max = setup.players - 1;
  let error = "";
  if (max < 1) error = "Servono almeno 2 invitati per iniziare.";
  else if (value < 1 || value > max) {
    error = max === 1 ? "Con 2 invitati il traditore può essere solo 1." : `Scegli un numero da 1 a ${max}.`;
  }
  $("traitors-error").textContent = error;
  return error ? null : value;
}

/* === 2. Fase Creazione Task (1-3 task + bottone Gemini AI) === */

function populateTaskInputs(tasks) {
  for (let i = 0; i < 3; i++) {
    $(`task-input-${i}`).value = tasks[i] || "";
  }
}

function renderTasksPhase(state, isHost) {
  const showWaiting = isHost || Boolean(state.my_tasks_ready);
  $("tasks-editor").hidden = showWaiting;
  $("tasks-waiting").hidden = !showWaiting;

  if (showWaiting) {
    $("tasks-host-badge").hidden = !isHost;
    $("tasks-waiting-title").textContent = isHost ? "Raccolta Task in corso" : "Task registrate!";
    $("my-submitted-list").hidden = isHost;
    $("edit-tasks-btn").hidden = isHost;

    if (!isHost) {
      $("my-submitted-list").replaceChildren(
        ...(state.my_submitted_tasks || []).map((txt, idx) => {
          const li = document.createElement("li");
          li.textContent = `${idx + 1}. ${txt}`;
          return li;
        })
      );
    }

    const total = state.players.length;
    const done = state.ready_count || 0;
    const collected = state.collected_tasks_count || 0;
    $("tasks-progress").textContent = isHost
      ? `Pronti: ${done} / ${total} invitati · ${collected} task`
      : `Pronti: ${done} / ${total} invitati`;

    const missing = state.players.filter((p) => !p.tasks_ready).map((p) => p.name);
    $("tasks-missing-names").hidden = isHost;
    if (!isHost) {
      $("tasks-missing-names").textContent = missing.length
        ? `In attesa di: ${missing.join(", ")}`
        : "Tutti pronti! Assegnazione ruoli…";
    }

    const hostList = $("tasks-host-players");
    hostList.hidden = !isHost;
    if (isHost) {
      hostList.replaceChildren(
        ...state.players.map((p) => {
          const li = document.createElement("li");
          const span = document.createElement("span");
          span.className = "player-row-name";
          span.textContent = p.name;
          if (!p.online) {
            const off = document.createElement("span");
            off.className = "offline-tag";
            off.textContent = " · standby";
            span.appendChild(off);
          }

          const right = document.createElement("span");
          right.className = "player-row-actions";
          const st = document.createElement("span");
          st.className = "guest-status";
          st.textContent = p.tasks_ready ? "✓ Pronto" : "⏳ Scrive…";
          right.append(st, createKickButton(p, () => renderTasksPhase(latestState, true)));

          li.append(span, right);
          return li;
        })
      );
    }

    const forceBtn = $("force-start-night");
    forceBtn.hidden = !isHost;
    forceBtn.disabled = collected < 1 || total < 2;
  }
}

for (const btn of document.querySelectorAll(".ai-btn")) {
  btn.onclick = () =>
    withButton(btn, async () => {
      const slot = Number(btn.dataset.slot);
      const oldText = btn.textContent;
      btn.textContent = "✨ Genero…";
      try {
        const currentValues = [0, 1, 2]
          .map((i) => $(`task-input-${i}`).value.trim())
          .filter(Boolean);
        const res = await api("/api/generate-task", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: session?.code, exclude: currentValues }),
        });
        $(`task-input-${slot}`).value = res.task || "";
      } finally {
        btn.textContent = oldText;
      }
    });
}

$("submit-tasks-btn").onclick = () => {
  const tasks = [0, 1, 2]
    .map((i) => $(`task-input-${i}`).value.trim())
    .filter(Boolean);
  if (tasks.length < 1) {
    $("message").textContent = "Inserisci almeno una task (scritta da te o generata con ✨ AI).";
    return;
  }
  $("message").textContent = "";
  send({ type: "submit_tasks", tasks });
};

$("edit-tasks-btn").onclick = () => {
  populateTaskInputs(latestState?.my_submitted_tasks || []);
  send({ type: "edit_tasks" });
};

$("force-start-night").onclick = () => send({ type: "force_start_night" });

/* === 3. Fase Notte (Menu a tendina Traditore & Leale) === */

function notesStorageKey() {
  return `notes_${session?.code || ""}_${session?.token || ""}`;
}

function renderNight(state) {
  if (!state) return;
  const isHost = Boolean(state.is_host);
  const isOffer = !isHost && (state.role === "traitor_offer" || Boolean(state.traitor_offer));
  const isTraitor = !isHost && !isOffer && state.role === "traitor";
  const isCover = !isHost && !isOffer && nightView === "cover";

  const container = $("night-body");

  if (isOffer) {
    $("menu-wrap").hidden = true;
    setBodyTheme({
      atHome: false,
      traitorOffer: true,
      cover: false,
      hasHud: true,
    });
    updateHudClock();
    container.replaceChildren();

    const pill = document.createElement("span");
    pill.className = "role-pill traitor";
    pill.textContent = "🗡️ Proposta Segreta";

    const title = document.createElement("h2");
    title.textContent = "Vuoi essere un Traditore?";

    const taskWord = state.tasks_per_traitor === 1 ? "1 task segreta" : `${state.tasks_per_traitor} task segrete`;
    const desc = document.createElement("p");
    desc.className = "small-note";
    desc.textContent =
      `Sei stato scelto per agire nell'ombra! Se accetti, riceverai ${taskWord} ` +
      `da completare entro le ${state.vote_time} senza farti smascherare al voto.`;

    const warn = document.createElement("p");
    warn.className = "small-note";
    warn.textContent =
      "Le task verranno svelate solo se accetti. Se rifiuti, resterai un Leale e l'offerta passerà casualmente a un altro invitato.";

    const actions = document.createElement("div");
    actions.className = "offer-actions";

    const acceptBtn = document.createElement("button");
    acceptBtn.type = "button";
    acceptBtn.textContent = "Accetta il ruolo";

    const declineBtn = document.createElement("button");
    declineBtn.type = "button";
    declineBtn.className = "secondary";
    declineBtn.textContent = "Rifiuta (resta Leale)";

    acceptBtn.onclick = () => {
      acceptBtn.disabled = true;
      declineBtn.disabled = true;
      send({ type: "respond_traitor_offer", accept: true });
    };
    declineBtn.onclick = () => {
      acceptBtn.disabled = true;
      declineBtn.disabled = true;
      send({ type: "respond_traitor_offer", accept: false });
    };

    actions.append(acceptBtn, declineBtn);
    container.append(pill, title, desc, warn, actions);
    return;
  }

  $("menu-wrap").hidden = false;
  setBodyTheme({
    atHome: false,
    traitorOffer: false,
    cover: isCover,
    hasHud: true,
  });
  updateHudClock();
  buildMenuItems(state, isHost);

  if (nightView === "kill" && isTraitor) {
    if (state.can_kill) {
      container.replaceChildren();
      renderKillPicker(container, state, false);
      return;
    }
    nightView = "tasks";
  }

  if (nightView === "tasks" && isTraitor) {
    renderTraitorTasksView(container, state);
    return;
  }

  if (nightView === "loyal_mission" && !isTraitor && !isHost) {
    if (state.loyal_mission) {
      renderLoyalMissionView(container, state);
      return;
    }
    // Se l'ora è scaduta mentre guardava la missione, torna alla schermata Ruolo
    nightView = "role";
  }

  container.replaceChildren();

  if (isCover) {
    const title = document.createElement("h2");
    title.textContent = "🥂 Capodanno Edition";
    const p = document.createElement("p");
    p.className = "small-note";
    p.textContent = `Partita in corso nella stanza ${state.code}. Schermata coperta per non far sbirciare il tuo ruolo a tavola.`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Mostra di nuovo il mio ruolo";
    btn.onclick = () => {
      nightView = isTraitor ? "tasks" : "role";
      renderNight(latestState);
    };
    container.append(title, p, btn);
    return;
  }

  if (nightView === "allies" && isTraitor) {
    const pill = document.createElement("span");
    pill.className = "role-pill traitor";
    pill.textContent = "Congrega Segreta";

    const title = document.createElement("h2");
    title.textContent = "Gli altri Traditori";

    const allies = state.fellow_traitors || [];
    const pendingCount = state.pending_traitors_count || 0;
    const sub = document.createElement("p");
    sub.className = "small-note";
    if (allies.length > 1) {
      sub.textContent = "Ecco i Traditori confermati di questa serata:";
    } else if (pendingCount > 0) {
      sub.textContent = "Sei il primo Traditore confermato:";
    } else {
      sub.textContent = "Sei l'unico Traditore in questa partita!";
    }

    const ul = document.createElement("ul");
    ul.className = "allies-list";
    for (const a of allies) {
      const li = document.createElement("li");
      li.textContent = `🗡️ ${a.name}${a.me ? " (tu)" : ""}`;
      ul.appendChild(li);
    }

    container.append(pill, title, sub, ul);

    if (pendingCount > 0) {
      const pend = document.createElement("p");
      pend.className = "small-note";
      pend.textContent =
        pendingCount === 1
          ? "⏳ 1 altro candidato sta ancora decidendo se accettare l'offerta…"
          : `⏳ ${pendingCount} altri candidati stanno ancora decidendo se accettare l'offerta…`;
      container.appendChild(pend);
    }

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "secondary";
    backBtn.textContent = "Torna alle mie Task";
    backBtn.onclick = () => {
      nightView = "tasks";
      renderNight(latestState);
    };
    container.appendChild(backBtn);
    return;
  }

  if (nightView === "notes") {
    const title = document.createElement("h2");
    title.textContent = "Taccuino Sospetti";
    const sub = document.createElement("p");
    sub.className = "small-note";
    sub.textContent = "Appunti privati salvati solo sul tuo telefono:";
    const area = document.createElement("textarea");
    area.className = "notes-area";
    area.placeholder = "Segna qui comportamenti o richieste strane degli altri invitati…";
    area.value = localStorage.getItem(notesStorageKey()) || "";
    area.oninput = () => localStorage.setItem(notesStorageKey(), area.value);
    container.append(title, sub, area);
    return;
  }

  if (nightView === "guests") {
    const title = document.createElement("h2");
    title.textContent = `${state.players.length} Invitati in gioco`;
    const ul = document.createElement("ul");
    for (const p of state.players) {
      const li = document.createElement("li");
      const span = document.createElement("span");
      span.className = "player-row-name";
      span.textContent = p.name + (p.me ? " (tu)" : "");
      if (!p.online) {
        const off = document.createElement("span");
        off.className = "offline-tag";
        off.textContent = " · standby";
        span.appendChild(off);
      }
      li.appendChild(span);
      if (isHost) {
        li.appendChild(createKickButton(p, () => renderNight(latestState)));
      }
      ul.appendChild(li);
    }
    container.append(title, ul);
    if (isHost) {
      const backBtn = document.createElement("button");
      backBtn.type = "button";
      backBtn.className = "secondary";
      backBtn.textContent = "Torna ai Controlli Host";
      backBtn.onclick = () => {
        nightView = "host";
        renderNight(latestState);
      };
      container.appendChild(backBtn);
    }
    return;
  }

  if (isHost) {
    const prevCustomFocus = document.activeElement?.id === "host-custom-loyal-mins";
    const prevCustomValue = prevCustomFocus ? document.activeElement.value : null;

    container.replaceChildren();

    const pill = document.createElement("span");
    pill.className = "role-pill host-pill";
    pill.textContent = "🖥️ Regia Host";

    const title = document.createElement("h2");
    title.textContent = "Partita in corso";

    const onlineCount = state.players.filter((p) => p.online).length;
    const summary = document.createElement("p");
    summary.className = "small-note";
    summary.textContent =
      `Stanza ${state.code} · ${state.players.length} invitati (${onlineCount} online) · ` +
      `${state.traitors_count} ${state.traitors_count === 1 ? "Traditore" : "Traditori"} · ` +
      `${state.tasks_per_traitor} task a testa. Votazioni alle ${state.vote_time}.`;

    const curMins = state.loyal_mission_minutes || 60;
    const adminIntervalBox = document.createElement("div");
    adminIntervalBox.className = "admin-interval-box";

    const intervalLabel = document.createElement("strong");
    intervalLabel.textContent = `Task Leali (⚡ Voto 2x / 🛡️ Scudo): ogni ${formatMinutesLabel(curMins)}`;

    const hostLoyalStatus = document.createElement("p");
    hostLoyalStatus.className = "small-note";
    hostLoyalStatus.dataset.hostLoyalTimer = "1";
    if (state.loyal_mission_expires_at) {
      hostLoyalStatus.textContent =
        `⚡🛡️ Prossima task Leale (${formatMinutesLabel(curMins)}) tra ${formatDurationMMSS(state.loyal_mission_expires_at)}`;
    }

    const presetRow = document.createElement("div");
    presetRow.className = "preset-row";
    for (const [mins, label] of [
      [30, "Ogni 30 min"],
      [60, "Ogni ora (60m)"],
    ]) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "preset-chip" + (curMins === mins ? " active" : "");
      chip.textContent = label;
      chip.onclick = () => send({ type: "set_loyal_mission_interval", minutes: mins });
      presetRow.appendChild(chip);
    }

    const customRow = document.createElement("div");
    customRow.className = "admin-custom-row";
    const customInput = document.createElement("input");
    customInput.id = "host-custom-loyal-mins";
    customInput.type = "text";
    customInput.inputMode = "numeric";
    customInput.maxLength = 3;
    customInput.setAttribute("aria-label", "Minuti personalizzati task Leali");
    customInput.value = prevCustomValue !== null ? prevCustomValue : String(curMins);
    const minSpan = document.createElement("span");
    minSpan.className = "small-note";
    minSpan.textContent = "min";
    const applyCustomBtn = document.createElement("button");
    applyCustomBtn.type = "button";
    applyCustomBtn.textContent = "Imposta";
    const applyMinutes = () => {
      const raw = customInput.value.trim();
      const val = /^\d+$/.test(raw) ? Number(raw) : 0;
      if (val < 1 || val > 300) {
        $("message").textContent = "Inserisci un numero di minuti tra 1 e 300.";
        return;
      }
      $("message").textContent = "";
      send({ type: "set_loyal_mission_interval", minutes: val });
    };
    applyCustomBtn.onclick = applyMinutes;
    customInput.onkeydown = (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        applyMinutes();
      }
    };
    customRow.append(customInput, minSpan, applyCustomBtn);

    const rotateLoyalBtn = document.createElement("button");
    rotateLoyalBtn.type = "button";
    rotateLoyalBtn.className = "secondary";
    rotateLoyalBtn.textContent = "🔄 Estrai subito nuovo Leale (Task Bonus)";
    rotateLoyalBtn.onclick = () => send({ type: "rotate_loyal_mission" });

    adminIntervalBox.append(intervalLabel, hostLoyalStatus, presetRow, customRow, rotateLoyalBtn);

    const sub = document.createElement("p");
    sub.className = "small-note";
    sub.textContent = "Comandi Host per timer partita, fase Kill e votazioni:";

    const box = document.createElement("div");
    box.className = "host-controls-box";

    const row = document.createElement("div");
    row.className = "host-row";
    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "secondary";
    minus.textContent = "−10 min";
    minus.onclick = () => send({ type: "extend_time", minutes: -10 });

    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "secondary";
    plus.textContent = "+10 min";
    plus.onclick = () => send({ type: "extend_time", minutes: 10 });
    row.append(minus, plus);

    const voteNow = document.createElement("button");
    voteNow.type = "button";
    voteNow.textContent = "Passa a Kill / Votazioni Ora";
    voteNow.onclick = () => send({ type: "start_voting_now" });

    const guestsBtn = document.createElement("button");
    guestsBtn.type = "button";
    guestsBtn.className = "secondary";
    guestsBtn.textContent = `Gestisci / Espelli Invitati (${state.players.length})`;
    guestsBtn.onclick = () => {
      nightView = "guests";
      renderNight(latestState);
    };

    box.append(row, voteNow, guestsBtn);
    container.append(pill, title, summary, adminIntervalBox, sub, box);
    if (prevCustomFocus) {
      customInput.focus();
      customInput.setSelectionRange(customInput.value.length, customInput.value.length);
    }
    return;
  }

  // Vista "role" (predefinita per i Leali, selezionabile anche dai Traditori)
  const pill = document.createElement("span");
  pill.className = "role-pill " + (isTraitor ? "traitor" : "loyal");
  pill.textContent = isTraitor ? "Ruolo: Traditore" : "Ruolo: Leale";

  const title = document.createElement("h2");
  title.textContent = isTraitor ? "Agisci nell'ombra" : "Osserva gli invitati";

  const desc = document.createElement("p");
  desc.className = "small-note";
  if (isTraitor) {
    desc.textContent =
      `Alle ${state.vote_time} si voterà! Vinci se completi tutte le tue ${state.tasks_per_traitor} task ` +
      `e non finisci tra i ${state.traitors_count} invitati più votati.`;
  } else {
    desc.textContent =
      `Ci sono ${state.traitors_count} Traditori alla festa: ognuno deve completare ${state.tasks_per_traitor} task ` +
      `entro le ${state.vote_time}. Scopri chi si comporta in modo sospetto e smascherali al voto!`;
  }

  const actionBtn = document.createElement("button");
  actionBtn.type = "button";
  if (isTraitor) {
    actionBtn.textContent = "Vai alle mie Task";
    actionBtn.onclick = () => {
      nightView = "tasks";
      renderNight(latestState);
    };
  } else {
    actionBtn.textContent = "Apri Taccuino Sospetti";
    actionBtn.onclick = () => {
      nightView = "notes";
      renderNight(latestState);
    };
  }

  const coverBtn = document.createElement("button");
  coverBtn.type = "button";
  coverBtn.className = "secondary";
  coverBtn.textContent = "Copri schermo (Tavolo)";
  coverBtn.onclick = () => {
    nightView = "cover";
    renderNight(latestState);
  };

  container.append(pill, title, desc);

  if (!isTraitor && state.loyal_mission) {
    const isShield = state.loyal_mission.reward === "shield";
    const lmBox = document.createElement("div");
    lmBox.className = "loyal-mission-banner";

    const lmHead = document.createElement("strong");
    if (state.loyal_mission.done) {
      lmHead.textContent = isShield
        ? "🛡️ Missione completata! (Scudo Anti-Kill attivo)"
        : "⚡ Missione completata! (Voto 2x attivo)";
    } else {
      lmHead.textContent = isShield
        ? "🛡️ Sei stato estratto per la Missione Scudo!"
        : "⚡ Sei stato estratto per la Missione Voto Doppio!";
    }

    const lmTimer = document.createElement("span");
    lmTimer.className = "loyal-mission-timer";
    lmTimer.dataset.loyalMissionTimer = "1";
    lmTimer.textContent = `⏳ Tempo rimasto: ${formatDurationMMSS(state.loyal_mission.expires_at)}`;

    const lmBtn = document.createElement("button");
    lmBtn.type = "button";
    lmBtn.textContent = state.loyal_mission.done
      ? "Vedi / Modifica Report Missione"
      : isShield
        ? "Apri Task per ottenere lo Scudo"
        : "Apri Task per il Voto Doppio (2x)";
    lmBtn.onclick = () => {
      nightView = "loyal_mission";
      renderNight(latestState);
    };

    lmBox.append(lmHead, lmTimer, lmBtn);
    container.append(lmBox);
  }
  if (!isTraitor && state.my_double_vote && !(state.loyal_mission && state.loyal_mission.reward !== "shield" && state.loyal_mission.done)) {
    const dv = document.createElement("p");
    dv.className = "double-vote-banner";
    dv.textContent = "⚡ Voto Doppio sbloccato! Alle votazioni finali le tue scelte varranno 2 punti.";
    container.append(dv);
  }
  if (!isTraitor && state.my_has_shield && !(state.loyal_mission && state.loyal_mission.reward === "shield" && state.loyal_mission.done)) {
    const sh = document.createElement("p");
    sh.className = "shield-banner";
    sh.textContent = "🛡️ Scudo Anti-Kill attivo! Sei protetto se un Traditore prova a eliminarti.";
    container.append(sh);
  }

  container.append(actionBtn, coverBtn);
}

function renderLoyalMissionView(container, state) {
  const lm = state.loyal_mission;
  if (!lm) return;

  if (lm.id !== lastLoyalMissionId) {
    lastLoyalMissionId = lm.id;
    loyalReportDraft = lm.report || "";
    if (loyalReportTimer !== null) {
      clearTimeout(loyalReportTimer);
      loyalReportTimer = null;
    }
  }

  const isShield = lm.reward === "shield";
  const durLabel = formatMinutesLabel(lm.duration_minutes || state.loyal_mission_minutes || 60);

  let root = container.querySelector("[data-loyal-mission-root]");
  if (!root || root.dataset.missionId !== lm.id) {
    container.replaceChildren();
    root = document.createElement("div");
    root.className = "subview";
    root.dataset.loyalMissionRoot = "1";
    root.dataset.missionId = lm.id;

    const pill = document.createElement("span");
    pill.className = "role-pill loyal";
    pill.textContent = isShield ? "🛡️ Missione Scudo Leale" : "⚡ Missione Voto Doppio";

    const title = document.createElement("h2");
    title.textContent = isShield ? "Ottieni lo Scudo Anti-Kill" : "Guadagna il Voto Doppio (2x)";

    const timerBadge = document.createElement("span");
    timerBadge.className = "loyal-mission-timer";
    timerBadge.dataset.loyalMissionTimer = "1";

    const info = document.createElement("p");
    info.className = "small-note";
    info.textContent = isShield
      ? `Completa e riporta questa task entro ${durLabel}: otterrai uno SCUDO segreto per non farti killare dai Traditori!`
      : `Completa e riporta questa task entro ${durLabel}: il tuo voto finale varrà DOPPIO (2 punti)!`;

    const item = document.createElement("div");
    item.className = "task-check-item";
    item.dataset.loyalItem = "1";

    const topRow = document.createElement("div");
    topRow.className = "task-row-top";

    const headerBtn = document.createElement("button");
    headerBtn.type = "button";
    headerBtn.className = "task-check-header";
    const box = document.createElement("span");
    box.className = "check-box";
    const txt = document.createElement("span");
    txt.className = "task-text";
    headerBtn.append(box, txt);
    topRow.append(headerBtn);

    const reportBox = document.createElement("div");
    reportBox.className = "task-report-box";

    const reportHead = document.createElement("div");
    reportHead.className = "task-report-head";
    const reportLabel = document.createElement("label");
    reportLabel.htmlFor = "loyal-mission-report";
    reportLabel.textContent = `📝 Report (entro ${durLabel})`;
    const reportStatus = document.createElement("span");
    reportStatus.className = "task-report-status";
    reportStatus.dataset.loyalReportStatus = "1";
    reportHead.append(reportLabel, reportStatus);

    const area = document.createElement("textarea");
    area.id = "loyal-mission-report";
    area.className = "task-report-input";
    area.rows = 3;
    area.maxLength = 2000;
    area.placeholder = "Racconta brevemente come hai portato a termine la task…";

    area.oninput = () => {
      autoSizeReportTextarea(area);
      scheduleLoyalReportSave(area.value, reportStatus);
    };
    area.onblur = () => {
      if (loyalReportTimer !== null) {
        clearTimeout(loyalReportTimer);
        loyalReportTimer = null;
        send({ type: "set_loyal_mission_report", report: area.value });
      }
    };

    reportBox.append(reportHead, area);
    item.append(topRow, reportBox);

    const statusBanner = document.createElement("p");
    statusBanner.className = isShield ? "shield-banner" : "double-vote-banner";
    statusBanner.dataset.loyalDoneBanner = "1";
    statusBanner.hidden = true;
    statusBanner.textContent = isShield
      ? "🛡️ Scudo sbloccato! Se un Traditore proverà a killarti prima delle votazioni, sarai protetto!"
      : "🏆 Task completata in tempo! Alle votazioni finali il tuo voto varrà 2x!";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "secondary";
    backBtn.textContent = "Torna al mio Ruolo";
    backBtn.onclick = () => {
      flushPendingReports();
      nightView = "role";
      renderNight(latestState);
    };

    root.append(pill, title, timerBadge, info, item, statusBanner, backBtn);
    container.appendChild(root);
  }

  const timerBadge = root.querySelector("[data-loyal-mission-timer]");
  timerBadge.textContent = `⏳ Tempo rimasto: ${formatDurationMMSS(lm.expires_at)}`;

  const item = root.querySelector("[data-loyal-item]");
  const headerBtn = item.querySelector(".task-check-header");
  const box = item.querySelector(".check-box");
  const txt = item.querySelector(".task-text");
  const area = item.querySelector(".task-report-input");
  const reportStatus = root.querySelector("[data-loyal-report-status]");
  const doneBanner = root.querySelector("[data-loyal-done-banner]");

  item.classList.toggle("done", Boolean(lm.done));
  box.textContent = lm.done ? "✓" : "";
  txt.textContent = lm.text;
  doneBanner.hidden = !lm.done;

  headerBtn.onclick = () => {
    flushPendingReports();
    send({ type: "toggle_loyal_mission" });
  };

  const serverReport = lm.report || "";
  if (document.activeElement !== area && loyalReportTimer === null) {
    area.value = serverReport;
    loyalReportDraft = serverReport;
    reportStatus.textContent = serverReport ? "✓ Salvato" : "Da compilare";
    autoSizeReportTextarea(area);
  }
}

function renderTraitorTasksView(container, state) {
  const tasks = state.my_tasks || [];
  const doneCount = tasks.filter((t) => t.done).length;
  const subText = `Completale tutte entro le ${state.vote_time} (${doneCount}/${tasks.length} svolte):`;

  let root = container.querySelector("[data-traitor-tasks-root]");
  if (!root) {
    container.replaceChildren();
    root = document.createElement("div");
    root.className = "subview";
    root.dataset.traitorTasksRoot = "1";

    const pill = document.createElement("span");
    pill.className = "role-pill traitor";
    pill.textContent = "Sei un Traditore";

    const title = document.createElement("h2");
    title.textContent = "Le tue Task Segrete";

    const sub = document.createElement("p");
    sub.className = "small-note";
    sub.dataset.tasksSubtitle = "1";

    const list = document.createElement("div");
    list.className = "task-checklist";
    list.dataset.tasksList = "1";

    const hint = document.createElement("p");
    hint.className = "small-note";
    hint.textContent = "Spunta le task svolte e tocca la freccia ▾ a destra per aprire o chiudere il report.";

    const killBanner = document.createElement("div");
    killBanner.className = "kill-unlock-banner";
    killBanner.dataset.killUnlockBox = "1";
    killBanner.hidden = true;
    const killInfo = document.createElement("strong");
    killInfo.dataset.killUnlockText = "1";
    const killOpenBtn = document.createElement("button");
    killOpenBtn.type = "button";
    killOpenBtn.dataset.killUnlockBtn = "1";
    killOpenBtn.onclick = () => {
      flushPendingReports();
      nightView = "kill";
      renderNight(latestState);
    };
    killBanner.append(killInfo, killOpenBtn);

    root.append(pill, title, sub, list, killBanner, hint);
    container.appendChild(root);
  }

  root.querySelector("[data-tasks-subtitle]").textContent = subText;
  const killBanner = root.querySelector("[data-kill-unlock-box]");
  if (killBanner) {
    killBanner.hidden = !state.can_kill;
    if (state.can_kill) {
      const loyals = state.killable_loyals || [];
      const chosen = loyals.find((l) => l.pid === state.my_kill_target_pid);
      killBanner.querySelector("[data-kill-unlock-text]").textContent = chosen
        ? `💀 Kill pronta per fine notte: ${chosen.name}`
        : "💀 Tutte le task completate! Puoi eliminare 1 Leale prima delle votazioni.";
      killBanner.querySelector("[data-kill-unlock-btn]").textContent = chosen
        ? "Cambia bersaglio Kill"
        : "Scegli il Leale da killare";
    }
  }
  const list = root.querySelector("[data-tasks-list]");

  // Rimuove eventuali card non più presenti (es. nuova partita)
  const validIds = new Set(tasks.map((t) => t.id));
  for (const child of Array.from(list.children)) {
    if (!validIds.has(child.dataset.taskId)) child.remove();
  }

  for (const t of tasks) {
    if (!t.done) {
      openReportDrawers.delete(t.id);
    }

    let item = list.querySelector(`[data-task-id="${t.id}"]`);
    if (!item) {
      item = document.createElement("div");
      item.className = "task-check-item";
      item.dataset.taskId = t.id;

      const topRow = document.createElement("div");
      topRow.className = "task-row-top";

      const headerBtn = document.createElement("button");
      headerBtn.type = "button";
      headerBtn.className = "task-check-header";
      const box = document.createElement("span");
      box.className = "check-box";
      const txt = document.createElement("span");
      txt.className = "task-text";
      headerBtn.append(box, txt);

      const arrowBtn = document.createElement("button");
      arrowBtn.type = "button";
      arrowBtn.className = "drawer-btn";
      arrowBtn.dataset.reportToggle = t.id;
      arrowBtn.title = "Apri/chiudi report della task";
      arrowBtn.setAttribute("aria-label", "Apri o chiudi report della task");
      const arrowIcon = document.createElement("span");
      arrowIcon.className = "drawer-arrow";
      arrowIcon.textContent = "▾";
      arrowBtn.appendChild(arrowIcon);

      topRow.append(headerBtn, arrowBtn);

      const drawerWrap = document.createElement("div");
      drawerWrap.className = "drawer-wrap";
      const drawerInner = document.createElement("div");
      drawerInner.className = "drawer-inner";

      const reportBox = document.createElement("div");
      reportBox.className = "task-report-box";

      const reportHead = document.createElement("div");
      reportHead.className = "task-report-head";
      const reportLabel = document.createElement("label");
      reportLabel.htmlFor = `report-${t.id}`;
      reportLabel.textContent = "📝 Report della task";
      const reportStatus = document.createElement("span");
      reportStatus.className = "task-report-status";
      reportStatus.dataset.reportStatus = t.id;
      reportHead.append(reportLabel, reportStatus);

      const area = document.createElement("textarea");
      area.id = `report-${t.id}`;
      area.className = "task-report-input";
      area.rows = 3;
      area.maxLength = 2000;
      area.placeholder = "Racconta cosa hai fatto per completarla…";

      area.oninput = () => {
        autoSizeReportTextarea(area);
        arrowBtn.classList.toggle("has-report", Boolean(area.value.trim()));
        scheduleReportSave(t.id, area.value, reportStatus);
      };
      area.onblur = () => {
        if (reportTimers.has(t.id)) {
          clearTimeout(reportTimers.get(t.id));
          reportTimers.delete(t.id);
          send({ type: "set_task_report", task_id: t.id, report: area.value });
        }
      };

      arrowBtn.onclick = (e) => {
        e.stopPropagation();
        const willOpen = !openReportDrawers.has(t.id);
        if (willOpen) {
          openReportDrawers.add(t.id);
        } else {
          flushPendingReports();
          openReportDrawers.delete(t.id);
        }
        drawerWrap.classList.toggle("open", willOpen);
        arrowBtn.setAttribute("aria-expanded", String(willOpen));
        area.tabIndex = willOpen ? 0 : -1;
        if (willOpen) {
          setTimeout(() => {
            autoSizeReportTextarea(area);
            area.focus();
          }, 50);
        }
      };

      reportBox.append(reportHead, area);
      drawerInner.appendChild(reportBox);
      drawerWrap.appendChild(drawerInner);
      item.append(topRow, drawerWrap);
      list.appendChild(item);
    }

    const headerBtn = item.querySelector(".task-check-header");
    const box = item.querySelector(".check-box");
    const txt = item.querySelector(".task-text");
    const arrowBtn = item.querySelector(".drawer-btn");
    const drawerWrap = item.querySelector(".drawer-wrap");
    const reportStatus = item.querySelector(".task-report-status");
    const area = item.querySelector(".task-report-input");

    const isOpen = Boolean(t.done) && openReportDrawers.has(t.id);

    item.classList.toggle("done", Boolean(t.done));
    box.textContent = t.done ? "✓" : "";
    txt.textContent = t.text;
    headerBtn.onclick = () => {
      flushPendingReports();
      if (t.done) {
        openReportDrawers.delete(t.id);
      }
      send({ type: "toggle_task", task_id: t.id });
    };

    arrowBtn.hidden = !t.done;
    arrowBtn.setAttribute("aria-expanded", String(isOpen));
    drawerWrap.classList.toggle("open", isOpen);
    area.tabIndex = isOpen ? 0 : -1;

    const serverReport = t.report || "";
    if (document.activeElement !== area && !reportTimers.has(t.id)) {
      area.value = serverReport;
      reportDrafts.set(t.id, serverReport);
      reportStatus.textContent = serverReport ? "✓ Salvato" : "Da compilare";
      if (isOpen) autoSizeReportTextarea(area);
    }
    arrowBtn.classList.toggle("has-report", Boolean((area.value || serverReport).trim()));
  }
}

function renderKillPicker(container, state, inKillingPhase) {
  const pill = document.createElement("span");
  pill.className = "role-pill traitor";
  pill.textContent = "💀 Uccisione Segreta";

  const title = document.createElement("h2");
  title.textContent = inKillingPhase ? "Effettua la tua Kill" : "Scegli chi eliminare";

  const sub = document.createElement("p");
  sub.className = "small-note";
  sub.textContent = inKillingPhase
    ? "Hai completato tutte le task! Scegli dalla lista dei Leali chi eliminare prima delle votazioni (il giocatore killato non potrà votare):"
    : "Hai completato tutte le tue task! Scegli un Leale da eliminare prima delle votazioni (puoi cambiarlo fino a fine notte):";

  const loyals = state.killable_loyals || [];
  const hasUntargeted = loyals.some((l) => !l.targeted_by);
  const ul = document.createElement("ul");
  ul.className = "ballot-list";

  if (loyals.length === 0) {
    const empty = document.createElement("p");
    empty.className = "small-note";
    empty.textContent = "Nessun Leale disponibile in questo momento.";
    container.append(pill, title, sub, empty);
  } else {
    for (const l of loyals) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      const isSelected = state.my_kill_target_pid === l.pid;
      const lockedByAlly = Boolean(l.targeted_by) && !isSelected && hasUntargeted;
      btn.className = "suspect-btn" + (isSelected ? " selected" : "");
      btn.disabled = lockedByAlly;

      const nameSpan = document.createElement("span");
      nameSpan.textContent = `🏮 ${l.name}`;

      const markSpan = document.createElement("span");
      if (isSelected) {
        markSpan.textContent = "💀 Vittima scelta";
      } else if (l.targeted_by) {
        markSpan.textContent = `🗡️ Scelto da ${l.targeted_by}`;
      } else {
        markSpan.textContent = "Elimina";
      }

      btn.append(nameSpan, markSpan);
      btn.onclick = () => {
        if (!inKillingPhase && isSelected) {
          send({ type: "set_kill_target", target_pid: "" });
        } else {
          send({ type: "set_kill_target", target_pid: l.pid });
        }
      };
      li.appendChild(btn);
      ul.appendChild(li);
    }
    container.append(pill, title, sub, ul);
  }

  if (inKillingPhase) {
    const skipBtn = document.createElement("button");
    skipBtn.type = "button";
    skipBtn.className = "secondary";
    skipBtn.textContent = "Non uccidere nessuno e passa al Voto";
    skipBtn.onclick = () => send({ type: "set_kill_target", target_pid: "" });
    container.appendChild(skipBtn);
  } else {
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "secondary";
    backBtn.textContent = "Torna alle mie Task";
    backBtn.onclick = () => {
      nightView = "tasks";
      renderNight(latestState);
    };
    container.appendChild(backBtn);
  }
}

function renderKilling(state, isHost) {
  const container = $("killing-body");
  container.replaceChildren();

  const doneCount = (state.kills_total_count || 0) - (state.kills_pending_count || 0);
  const totalCount = state.kills_total_count || 0;

  if (isHost) {
    const pill = document.createElement("span");
    pill.className = "role-pill host-pill";
    pill.textContent = "🖥️ Regia Host";

    const title = document.createElement("h2");
    title.textContent = "Fase Kill in corso";

    const desc = document.createElement("p");
    desc.className = "small-note";
    desc.textContent =
      `I Traditori che hanno completato tutte le task stanno scegliendo la vittima prima della Tavola Rotonda (${doneCount} / ${totalCount} pronti).`;

    const skipBtn = document.createElement("button");
    skipBtn.type = "button";
    skipBtn.textContent = "Passa subito alle Votazioni";
    skipBtn.onclick = () => send({ type: "skip_killing_to_voting" });

    container.append(pill, title, desc, skipBtn);
    return;
  }

  if (state.can_kill && !state.my_kill_confirmed) {
    renderKillPicker(container, state, true);
    return;
  }

  if (state.can_kill && state.my_kill_confirmed) {
    const pill = document.createElement("span");
    pill.className = "role-pill traitor";
    pill.textContent = "💀 Kill Registrata";

    const title = document.createElement("h2");
    title.textContent = "Scelta confermata";

    const sub = document.createElement("p");
    sub.className = "small-note";
    sub.textContent = `In attesa che tutti i Traditori idonei confermino (${doneCount} / ${totalCount})…`;
    container.append(pill, title, sub);
    return;
  }

  const title = document.createElement("h2");
  title.textContent = "🌑 Calano le Tenebre…";
  const sub = document.createElement("p");
  sub.className = "small-note";
  sub.textContent = "La notte è terminata! Preparazione della Tavola Rotonda in corso…";
  container.append(title, sub);
}

/* === 4. Fase Votazioni (ogni invitato vivo esprime N voti = numero Traditori) === */

function autoSizeReportTextarea(area) {
  area.style.height = "auto";
  area.style.height = `${Math.min(area.scrollHeight, 160)}px`;
}

function renderVoting(state, isHost) {
  const nRequired = state.traitors_count;
  const isKilled = !isHost && Boolean(state.my_killed);
  const showWaiting = isHost || (!isKilled && Boolean(state.my_voted));
  const aliveTotal = state.alive_voters_count ?? state.players.filter((p) => !p.killed).length;

  const killsBanner = $("voting-kills-banner");
  killsBanner.replaceChildren();
  const killedNames = state.night_kills?.killed_names || [];
  const shieldedCount = state.night_kills?.shielded_count || 0;
  const bannerLines = [];
  if (killedNames.length > 0) {
    bannerLines.push(
      killedNames.length === 1
        ? `💀 Eliminato dai Traditori: ${killedNames[0]} (non può votare)`
        : `💀 Eliminati dai Traditori: ${killedNames.join(", ")} (non possono votare)`
    );
  }
  if (state.my_shield_saved) {
    bannerLines.push("🛡️ Il tuo Scudo ha bloccato l'attacco di un Traditore! Sei vivo e puoi votare!");
  } else if (shieldedCount > 0) {
    bannerLines.push(
      shieldedCount === 1
        ? "🛡️ Uno Scudo ha bloccato un tentativo di kill dei Traditori!"
        : `🛡️ ${shieldedCount} Scudi hanno bloccato tentativi di kill dei Traditori!`
    );
  }
  killsBanner.hidden = bannerLines.length === 0;
  for (const line of bannerLines) {
    const p = document.createElement("p");
    p.className = "small-note";
    p.style.fontWeight = "700";
    p.textContent = line;
    killsBanner.appendChild(p);
  }

  $("voting-killed").hidden = !isKilled;
  $("voting-ballot").hidden = isKilled || showWaiting;
  $("voting-done").hidden = isKilled || !showWaiting;

  const missingAlive = state.players.filter((p) => !p.killed && !p.voted).map((p) => p.name);

  if (isKilled) {
    $("killed-voting-progress").textContent = `Hanno votato: ${state.voted_count || 0} / ${aliveTotal} in vita`;
    $("killed-voting-missing").textContent = missingAlive.length
      ? `Mancano: ${missingAlive.join(", ")}`
      : "Tutti i sopravvissuti hanno votato!";
    return;
  }

  if (!showWaiting) {
    const dvBadge = $("voting-double-badge");
    if (state.my_double_vote) {
      dvBadge.textContent = "⚡ Voto Doppio (2x) attivo! Ogni tua scelta vale 2 punti.";
      dvBadge.hidden = false;
    } else {
      dvBadge.hidden = true;
    }

    const parola = nRequired === 1 ? "1 sospettato" : `${nRequired} sospettati diversi`;
    $("voting-instruction").textContent = `Ci sono ${nRequired} Traditori in partita: vota ${parola}.`;

    const candidates = state.players.filter((p) => !p.me && !p.killed);
    const validIds = new Set(candidates.map((c) => c.pid));
    for (const id of Array.from(selectedVotes)) {
      if (!validIds.has(id)) selectedVotes.delete(id);
    }

    $("voting-counter").textContent = `Selezionati: ${selectedVotes.size} / ${nRequired}`;

    $("suspects-list").replaceChildren(
      ...candidates.map((c) => {
        const li = document.createElement("li");
        const btn = document.createElement("button");
        btn.type = "button";
        const isSel = selectedVotes.has(c.pid);
        btn.className = "suspect-btn" + (isSel ? " selected" : "");
        const nameSpan = document.createElement("span");
        nameSpan.textContent = c.name;
        const markSpan = document.createElement("span");
        markSpan.textContent = isSel ? "🎯 Votato" : "Scegli";
        btn.append(nameSpan, markSpan);
        btn.onclick = () => {
          if (selectedVotes.has(c.pid)) {
            selectedVotes.delete(c.pid);
          } else {
            if (selectedVotes.size >= nRequired) {
              if (nRequired === 1) {
                selectedVotes.clear();
              } else {
                $("message").textContent = `Puoi selezionare al massimo ${nRequired} persone.`;
                return;
              }
            }
            $("message").textContent = "";
            selectedVotes.add(c.pid);
          }
          renderVoting(latestState, isHost);
        };
        li.appendChild(btn);
        return li;
      })
    );

    const submitBtn = $("cast-votes-btn");
    submitBtn.disabled = selectedVotes.size !== nRequired;
    submitBtn.textContent =
      nRequired === 1 ? "Sigilla il Voto" : `Sigilla i ${nRequired} Voti`;
  } else {
    $("voting-host-badge").hidden = !isHost;
    $("voting-done-title").textContent = isHost ? "La Tavola Rotonda — Votazioni" : "Voto sigillato";
    $("my-votes-summary").hidden = isHost;
    if (!isHost) {
      const pidToName = Object.fromEntries(state.players.map((p) => [p.pid, p.name]));
      const votedNames = (state.my_votes || []).map((pid) => pidToName[pid] || "?");
      $("my-votes-summary").textContent = `Hai votato: ${votedNames.join(", ")}`;
    }
    $("voting-progress").textContent = `Hanno votato: ${state.voted_count || 0} / ${aliveTotal} in vita`;
    $("voting-missing").hidden = isHost;
    if (!isHost) {
      $("voting-missing").textContent = missingAlive.length
        ? `Mancano: ${missingAlive.join(", ")}`
        : "Tutti hanno votato!";
    }

    const hostList = $("voting-host-players");
    hostList.hidden = !isHost;
    if (isHost) {
      hostList.replaceChildren(
        ...state.players.map((p) => {
          const li = document.createElement("li");
          const span = document.createElement("span");
          span.className = "player-row-name";
          span.textContent = p.name;
          if (!p.online) {
            const off = document.createElement("span");
            off.className = "offline-tag";
            off.textContent = " · standby";
            span.appendChild(off);
          }

          const right = document.createElement("span");
          right.className = "player-row-actions";
          const st = document.createElement("span");
          st.className = "guest-status";
          st.textContent = p.killed ? "💀 Eliminato" : p.voted ? "✓ Votato" : "⏳ Attesa";
          right.append(st, createKickButton(p, () => renderVoting(latestState, true)));

          li.append(span, right);
          return li;
        })
      );
    }

    $("finish-voting-btn").hidden = !isHost;
  }
}

$("cast-votes-btn").onclick = () => {
  send({ type: "cast_votes", targets: Array.from(selectedVotes) });
};

$("finish-voting-btn").onclick = () => send({ type: "finish_voting" });

/* === 5. Fase Risultati Finali === */

function renderResults(state, isHost) {
  const res = state.results;
  if (!res) return;

  if (res.loyals_won) {
    $("results-headline").textContent = "🏮 Vincono i Leali!";
    $("results-sub").textContent =
      "Nessun Traditore è riuscito a completare tutte le task evitando di finire tra i più votati!";
  } else {
    const winners = res.winning_traitors.join(", ");
    $("results-headline").textContent =
      res.winning_traitors.length === 1
        ? `🗡️ Vince il Traditore ${winners}!`
        : `🗡️ Vincono i Traditori: ${winners}!`;
    $("results-sub").textContent =
      `Hanno completato tutte le task entro le ${state.vote_time} senza finire tra i più votati!`;
  }

  $("traitors-reveal").replaceChildren(
    ...res.traitors.map((tr) => {
      const card = document.createElement("div");
      card.className = "traitor-card" + (tr.won ? " winner" : "");

      const head = document.createElement("div");
      head.className = "traitor-card-head";
      const nameEl = document.createElement("span");
      nameEl.textContent = `🗡️ ${tr.name} (${tr.votes} ${tr.votes === 1 ? "voto" : "voti"})`;

      const tag = document.createElement("span");
      tag.className = "outcome-tag " + (tr.won ? "win" : "lose");
      if (tr.won) tag.textContent = "🏆 HA VINTO";
      else if (tr.unmasked) tag.textContent = "SMASCHERATO";
      else tag.textContent = `TASK ${tr.tasks_done}/${tr.tasks_total}`;
      head.append(nameEl, tag);
      card.appendChild(head);

      if (tr.kill_event) {
        const kn = document.createElement("div");
        const isShielded = tr.kill_event.outcome === "shielded";
        kn.className = "traitor-kill-note" + (isShielded ? " shielded" : "");
        kn.textContent = isShielded
          ? `🛡️ Tentata kill su ${tr.kill_event.victim_name} (bloccata dallo Scudo!)`
          : `💀 Ha eliminato: ${tr.kill_event.victim_name}`;
        card.appendChild(kn);
      }

      const doneTasks = (tr.tasks || []).filter((t) => t.done);
      if (doneTasks.length === 0) {
        const none = document.createElement("p");
        none.className = "traitor-no-tasks";
        none.textContent = "Nessuna task completata.";
        card.appendChild(none);
      } else {
        for (const t of doneTasks) {
          const drawerKey = `${tr.pid}_${t.id}`;
          const isOpen = openRecapDrawers.has(drawerKey);

          const block = document.createElement("div");
          block.className = "traitor-task-done-block";

          const toggleBtn = document.createElement("button");
          toggleBtn.type = "button";
          toggleBtn.className = "recap-task-toggle";
          toggleBtn.setAttribute("aria-expanded", String(isOpen));
          toggleBtn.title = "Apri/chiudi report della task";

          const row = document.createElement("span");
          row.className = "traitor-task-mini";
          const icon = document.createElement("span");
          icon.className = "done-icon";
          icon.textContent = "✓";
          const text = document.createElement("span");
          text.textContent = t.text;
          row.append(icon, text);

          const arrowBox = document.createElement("span");
          arrowBox.className = "recap-arrow-box";
          const arrowIcon = document.createElement("span");
          arrowIcon.className = "drawer-arrow";
          arrowIcon.textContent = "▾";
          arrowBox.appendChild(arrowIcon);

          toggleBtn.append(row, arrowBox);

          const drawerWrap = document.createElement("div");
          drawerWrap.className = "drawer-wrap" + (isOpen ? " open" : "");
          const drawerInner = document.createElement("div");
          drawerInner.className = "drawer-inner";

          const rep = document.createElement("p");
          const repText = (t.report || "").trim();
          rep.className = "traitor-task-report" + (repText ? "" : " empty");
          rep.textContent = repText ? `📝 «${repText}»` : "📝 Nessun report inserito.";
          drawerInner.appendChild(rep);
          drawerWrap.appendChild(drawerInner);

          toggleBtn.onclick = () => {
            const willOpen = !openRecapDrawers.has(drawerKey);
            if (willOpen) openRecapDrawers.add(drawerKey);
            else openRecapDrawers.delete(drawerKey);
            drawerWrap.classList.toggle("open", willOpen);
            toggleBtn.setAttribute("aria-expanded", String(willOpen));
          };

          block.append(toggleBtn, drawerWrap);
          card.appendChild(block);
        }
      }
      return card;
    })
  );

  const bonuses = res.loyal_bonuses || [];
  const bonusesBlock = $("loyal-bonuses-block");
  bonusesBlock.hidden = bonuses.length === 0;
  if (bonuses.length > 0) {
    $("loyal-bonuses-list").replaceChildren(
      ...bonuses.map((lb) => {
        const card = document.createElement("div");
        card.className = "traitor-card winner";
        const head = document.createElement("div");
        head.className = "traitor-card-head";
        const nameEl = document.createElement("span");
        nameEl.textContent = `🏮 ${lb.name}`;
        const tag = document.createElement("span");
        tag.className = "outcome-tag win";
        const bonusParts = [];
        if (lb.double_vote) bonusParts.push("⚡ 2x");
        if (lb.shield_used) bonusParts.push("🛡️ SCUDO USATO");
        else if (lb.has_shield) bonusParts.push("🛡️ SCUDO");
        tag.textContent = bonusParts.join(" · ") || "BONUS";
        head.append(nameEl, tag);
        card.appendChild(head);

        for (const m of lb.missions || []) {
          const row = document.createElement("div");
          row.className = "traitor-task-mini";
          const rIcon = m.reward === "shield" ? "🛡️" : "⚡";
          row.textContent = `${rIcon} ✓ ${m.text}`;
          card.appendChild(row);
          if ((m.report || "").trim()) {
            const rep = document.createElement("p");
            rep.className = "traitor-task-report";
            rep.textContent = `📝 «${m.report.trim()}»`;
            card.appendChild(rep);
          }
        }
        return card;
      })
    );
  }

  $("leaderboard-title").textContent =
    `Classifica Punti Voto (Smascherati i top ${res.traitors_count})`;

  $("results-leaderboard").replaceChildren(
    ...res.leaderboard.map((entry) => {
      const li = document.createElement("li");
      const left = document.createElement("span");
      const roleIcon = entry.role === "traitor" ? "🗡️ " : "🏮 ";
      left.textContent = `${roleIcon}${entry.name}`;
      if (entry.double_vote) {
        const b = document.createElement("span");
        b.className = "double-badge";
        b.textContent = "⚡ 2x";
        left.appendChild(b);
      }
      if (entry.has_shield) {
        const sb = document.createElement("span");
        sb.className = "shield-badge";
        sb.textContent = entry.shield_used ? "🛡️ Salvato" : "🛡️ Scudo";
        left.appendChild(sb);
      }
      if (entry.killed) {
        const kb = document.createElement("span");
        kb.className = "killed-badge";
        kb.textContent = "💀 Kill";
        left.appendChild(kb);
      }

      const rightWrap = document.createElement("span");
      rightWrap.className = "player-row-actions";

      const right = document.createElement("span");
      const vLabel = `${entry.votes} ${entry.votes === 1 ? "pt" : "pt"}`;
      if (entry.unmasked) {
        right.className = "unmasked-mark";
        right.textContent = `${vLabel} · Più votato`;
      } else {
        right.textContent = vLabel;
      }
      rightWrap.appendChild(right);
      if (isHost) {
        rightWrap.appendChild(createKickButton(entry, () => renderResults(latestState, true)));
      }
      li.append(left, rightWrap);
      return li;
    })
  );

  $("play-again-btn").hidden = !isHost;
  $("results-leave-btn").textContent = isHost ? "Chiudi stanza" : "Torna alla schermata iniziale";
}

$("play-again-btn").onclick = () => send({ type: "play_again" });

/* === Eventi Home, Navigazione & Setup === */

$("create").onclick = (e) =>
  withButton(e.target, async () => {
    const res = await api("/api/rooms", { method: "POST" });
    saveSession({ code: res.code, token: res.token, isHost: true, name: "Host", joined: false });
    connect("Host");
  });

$("go-join").onclick = () => show("code-form");

$("code-form").onsubmit = (e) => {
  e.preventDefault();
  withButton(e.submitter, async () => {
    const code = $("code").value.trim().toUpperCase();
    if (!code) throw new Error("Inserisci il codice.");
    const res = await api(`/api/rooms/${encodeURIComponent(code)}`);
    saveSession({ code: res.code, isHost: false, joined: false });
    askName();
  });
};

$("name-form").onsubmit = (e) => {
  e.preventDefault();
  $("message").textContent = "";
  const chosenName = $("name").value.trim();
  connect(chosenName);
};

for (const button of document.querySelectorAll(".back")) {
  button.onclick = () => goHome();
}

for (const button of document.querySelectorAll(".leave")) {
  button.onclick = () => {
    send({ type: "leave" });
    goHome("", true);
  };
}

$("open-setup").onclick = () => send({ type: "open_setup" });
$("close-setup").onclick = () => send({ type: "close_setup" });
$("start-from-lobby").onclick = () => send({ type: "start_tasks" });
$("start-from-setup").onclick = () => send({ type: "start_tasks" });

$("traitors").oninput = () => {
  const value = checkTraitors();
  if (value !== null) {
    setup.traitors = value;
    send({ type: "set_traitors", traitors: value });
  }
};
$("traitors").onblur = () => {
  if (checkTraitors() === null) {
    $("traitors").value = setup.traitors;
    checkTraitors();
  }
};

$("traitors-dec").onclick = () => {
  const next = Math.max(1, (checkTraitors() || setup.traitors) - 1);
  $("traitors").value = next;
  $("traitors").oninput();
};
$("traitors-inc").onclick = () => {
  const max = Math.max(1, setup.players - 1);
  const next = Math.min(max, (checkTraitors() || setup.traitors) + 1);
  $("traitors").value = next;
  $("traitors").oninput();
};

function checkTasksPerTraitor() {
  const text = $("tasks-per-traitor").value.trim();
  const value = /^\d+$/.test(text) ? Number(text) : 0;
  return value >= 1 && value <= 10 ? value : null;
}

$("tasks-per-traitor").oninput = () => {
  const val = checkTasksPerTraitor();
  if (val !== null) {
    setup.tasksPerTraitor = val;
    send({ type: "set_tasks_per_traitor", tasks_per_traitor: val });
  }
};
$("tasks-per-traitor").onblur = () => {
  if (checkTasksPerTraitor() === null) {
    $("tasks-per-traitor").value = setup.tasksPerTraitor;
  }
};
$("tasks-dec").onclick = () => {
  const next = Math.max(1, (checkTasksPerTraitor() || setup.tasksPerTraitor) - 1);
  $("tasks-per-traitor").value = next;
  $("tasks-per-traitor").oninput();
};
$("tasks-inc").onclick = () => {
  const next = Math.min(10, (checkTasksPerTraitor() || setup.tasksPerTraitor) + 1);
  $("tasks-per-traitor").value = next;
  $("tasks-per-traitor").oninput();
};

$("vote-time").onchange = () => {
  const val = $("vote-time").value;
  if (/^([01]\d|2[0-3]):([0-5]\d)$/.test(val)) {
    setup.voteTime = val;
    send({ type: "set_vote_time", vote_time: val });
  }
};

function checkLoyalMissionMinutes() {
  const text = $("loyal-mission-mins").value.trim();
  const value = /^\d+$/.test(text) ? Number(text) : 0;
  return value >= 1 && value <= 300 ? value : null;
}

$("loyal-mission-mins").oninput = () => {
  const val = checkLoyalMissionMinutes();
  if (val !== null) {
    setup.loyalMinutes = val;
    for (const chip of document.querySelectorAll("[data-loyal-preset]")) {
      chip.classList.toggle("active", Number(chip.dataset.loyalPreset) === val);
    }
    send({ type: "set_loyal_mission_interval", minutes: val });
  }
};
$("loyal-mission-mins").onblur = () => {
  if (checkLoyalMissionMinutes() === null) {
    $("loyal-mission-mins").value = setup.loyalMinutes;
  }
};
$("loyal-mins-dec").onclick = () => {
  const cur = checkLoyalMissionMinutes() || setup.loyalMinutes;
  const step = cur <= 15 ? 5 : 15;
  const next = Math.max(1, cur - step);
  $("loyal-mission-mins").value = next;
  $("loyal-mission-mins").oninput();
};
$("loyal-mins-inc").onclick = () => {
  const cur = checkLoyalMissionMinutes() || setup.loyalMinutes;
  const step = cur < 15 ? 5 : 15;
  const next = Math.min(300, cur + step);
  $("loyal-mission-mins").value = next;
  $("loyal-mission-mins").oninput();
};
for (const chip of document.querySelectorAll("[data-loyal-preset]")) {
  chip.onclick = () => {
    const mins = Number(chip.dataset.loyalPreset);
    $("loyal-mission-mins").value = mins;
    $("loyal-mission-mins").oninput();
  };
}

clockTimer = setInterval(updateHudClock, 1000);
updateRejoinButton();

if (session?.joined) connect(session.name);
else if (session?.code && session?.isHost) connect("Host");
else if (session?.code) askName();
