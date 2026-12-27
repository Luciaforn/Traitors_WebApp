"""Server del gioco The Traitors - Capodanno Edition: stanze + WebSocket + AI + persistenza."""
import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timedelta
import json
from pathlib import Path
import re
import secrets
import socket
import time

from aiohttp import WSMsgType, web

from ai_tasks import generate_party_task, load_api_key, pick_fallback_task

ROOT = Path(__file__).parent
STATIC = ROOT / "static"
STATE_FILE = ROOT / "rooms_state.json"
PORT = 8000

# Senza caratteri che si confondono a voce o a vista (I/1, O/0)
CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ"
CODE_LENGTH = 4
MAX_NAME = 20
MAX_TASK_CHARS = 140
MAX_REPORT_CHARS = 280
MAX_TASKS_PER_PLAYER = 3
MAX_TASKS_PER_TRAITOR = 10
# Una festa di Capodanno dura tutta la sera: teniamo vive le stanze per 16 ore
ROOM_TTL = 16 * 60 * 60
TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


@dataclass
class Player:
    token: str  # segreto: identifica il giocatore se ricarica o riapre il browser
    pid: str  # id pubblico usato per voti e UI senza esporre il token
    name: str
    ws: web.WebSocketResponse | None = None
    submitted_tasks: list[str] = field(default_factory=list)
    tasks_ready: bool = False
    role: str = "loyal"  # "loyal" oppure "traitor"
    assigned_tasks: list[dict] = field(default_factory=list)  # [{id, text, done}]
    votes: list[str] = field(default_factory=list)  # lista di pid votati
    voted: bool = False

    def to_dict(self) -> dict:
        return {
            "token": self.token,
            "pid": self.pid,
            "name": self.name,
            "submitted_tasks": self.submitted_tasks,
            "tasks_ready": self.tasks_ready,
            "role": self.role,
            "assigned_tasks": self.assigned_tasks,
            "votes": self.votes,
            "voted": self.voted,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "Player":
        return cls(
            token=d["token"],
            pid=d["pid"],
            name=d["name"],
            submitted_tasks=list(d.get("submitted_tasks", [])),
            tasks_ready=bool(d.get("tasks_ready", False)),
            role=d.get("role", "loyal"),
            assigned_tasks=[
                {
                    "id": str(t.get("id", "")),
                    "text": str(t.get("text", "")),
                    "done": bool(t.get("done", False)),
                    "report": str(t.get("report", "")),
                }
                for t in d.get("assigned_tasks", [])
            ],
            votes=list(d.get("votes", [])),
            voted=bool(d.get("voted", False)),
        )


@dataclass
class Room:
    code: str
    host_token: str
    # Connessione WebSocket del computer Host (non è un giocatore: né Leale né Traditore)
    host_ws: web.WebSocketResponse | None = field(default=None, repr=False, compare=False)
    # Fasi: "lobby" -> "setup" -> "tasks" -> "night" -> "voting" -> "results"
    phase: str = "lobby"
    traitors: int = 1
    tasks_per_traitor: int = 3
    vote_time: str = "01:00"
    voting_deadline_ts: float | None = None
    players: dict[str, Player] = field(default_factory=dict)
    kicked_tokens: set[str] = field(default_factory=set)
    last_active: float = field(default_factory=time.time)

    @property
    def online(self) -> list[Player]:
        return [p for p in self.players.values() if p.ws is not None]

    @property
    def has_connections(self) -> bool:
        return self.host_ws is not None or any(p.ws is not None for p in self.players.values())

    @property
    def max_traitors(self) -> int:
        """Deve restare almeno un leale tra gli invitati giocanti."""
        return max(1, len(self.players) - 1)

    def to_dict(self) -> dict:
        return {
            "code": self.code,
            "host_token": self.host_token,
            "phase": self.phase,
            "traitors": self.traitors,
            "tasks_per_traitor": self.tasks_per_traitor,
            "vote_time": self.vote_time,
            "voting_deadline_ts": self.voting_deadline_ts,
            "last_active": self.last_active,
            "kicked_tokens": list(self.kicked_tokens),
            "players": [p.to_dict() for p in self.players.values()],
        }

    @classmethod
    def from_dict(cls, d: dict) -> "Room":
        room = cls(
            code=d["code"],
            host_token=d["host_token"],
            phase=d.get("phase", "lobby"),
            traitors=int(d.get("traitors", 1)),
            tasks_per_traitor=int(d.get("tasks_per_traitor", 3)),
            vote_time=d.get("vote_time", "01:00"),
            voting_deadline_ts=d.get("voting_deadline_ts"),
            kicked_tokens=set(d.get("kicked_tokens", [])),
            last_active=float(d.get("last_active", time.time())),
        )
        for pd in d.get("players", []):
            p = Player.from_dict(pd)
            # Ignora eventuali vecchi salvataggi in cui l'host era registrato tra i giocatori
            if p.token == room.host_token:
                continue
            room.players[p.token] = p
        return room


rooms: dict[str, Room] = {}


def save_rooms() -> None:
    """Salva lo stato delle stanze su disco in modo atomico per resistere a riavvii."""
    try:
        payload = {"rooms": [r.to_dict() for r in rooms.values()]}
        tmp = STATE_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(STATE_FILE)
    except OSError:
        pass


def load_rooms() -> None:
    if not STATE_FILE.exists():
        return
    try:
        raw = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        now = time.time()
        for rd in raw.get("rooms", []):
            room = Room.from_dict(rd)
            if now - room.last_active <= ROOM_TTL:
                rooms[room.code] = room
    except (OSError, ValueError, KeyError):
        pass


def compute_next_occurrence_ts(hhmm: str) -> float:
    """Calcola il timestamp epoch della prossima occorrenza dell'orario HH:MM (es. 01:00)."""
    m = TIME_RE.match(hhmm)
    hour, minute = (int(m.group(1)), int(m.group(2))) if m else (1, 0)
    now = datetime.now()
    target = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if target <= now:
        target += timedelta(days=1)
    return target.timestamp()


def compute_results(room: Room) -> dict:
    """
    Calcola la classifica dei voti e i vincitori:
    - Con N traditori vengono smascherati i top N più votati (inclusi eventuali pareggi, purché con > 0 voti).
    - Ogni traditore che NON è tra i più votati E ha completato TUTTE le sue task ha vinto.
    - Se nessun traditore soddisfa entrambe le condizioni, vincono i Leali.
    """
    votes_by_pid: dict[str, int] = {p.pid: 0 for p in room.players.values()}
    voters_by_pid: dict[str, list[str]] = {p.pid: [] for p in room.players.values()}

    for voter in room.players.values():
        if not voter.voted:
            continue
        for target_pid in voter.votes:
            if target_pid in votes_by_pid:
                votes_by_pid[target_pid] += 1
                voters_by_pid[target_pid].append(voter.name)

    sorted_counts = sorted(votes_by_pid.values(), reverse=True)
    actual_traitors = sum(1 for p in room.players.values() if p.role == "traitor")
    if actual_traitors > 0 and len(room.players) >= 2:
        n_traitors = max(1, min(room.traitors, len(room.players) - 1))
    else:
        n_traitors = 0

    if n_traitors > 0 and sorted_counts:
        cutoff = sorted_counts[min(n_traitors, len(sorted_counts)) - 1]
        if cutoff > 0:
            unmasked_pids = {pid for pid, c in votes_by_pid.items() if c >= cutoff}
        else:
            unmasked_pids = {pid for pid, c in votes_by_pid.items() if c > 0}
    else:
        cutoff = 0
        unmasked_pids = set()

    leaderboard = []
    winning_traitors = []
    traitors_summary = []

    ordered_players = sorted(
        room.players.values(),
        key=lambda p: (-votes_by_pid[p.pid], p.name.casefold()),
    )

    for p in ordered_players:
        v_count = votes_by_pid[p.pid]
        unmasked = p.pid in unmasked_pids
        entry = {
            "pid": p.pid,
            "name": p.name,
            "role": p.role,
            "votes": v_count,
            "voters": voters_by_pid[p.pid],
            "unmasked": unmasked,
        }
        if p.role == "traitor":
            total_t = len(p.assigned_tasks)
            done_t = sum(1 for t in p.assigned_tasks if t.get("done"))
            all_done = total_t > 0 and done_t == total_t
            won = (not unmasked) and all_done
            entry["tasks"] = [
                {
                    "id": t.get("id"),
                    "text": t.get("text", ""),
                    "done": bool(t.get("done")),
                    "report": t.get("report", "") if t.get("done") else "",
                }
                for t in p.assigned_tasks
            ]
            entry["tasks_done"] = done_t
            entry["tasks_total"] = total_t
            entry["all_tasks_done"] = all_done
            entry["won"] = won
            traitors_summary.append(entry)
            if won:
                winning_traitors.append(p.name)
        leaderboard.append(entry)

    return {
        "traitors_count": n_traitors,
        "cutoff_votes": cutoff,
        "winning_traitors": winning_traitors,
        "loyals_won": len(winning_traitors) == 0,
        "traitors": traitors_summary,
        "leaderboard": leaderboard,
    }


def build_state_for(room: Room, me: Player | None = None, is_host: bool = False) -> dict:
    if room.phase in ("night", "voting", "results"):
        n_traitors = max(0, min(room.traitors, len(room.players)))
    else:
        n_traitors = min(room.traitors, room.max_traitors)

    state: dict = {
        "type": "state",
        "code": room.code,
        "phase": room.phase,
        "is_host": is_host,
        "host_online": room.host_ws is not None,
        "server_now": time.time(),
        "vote_time": room.vote_time,
        "voting_deadline_ts": room.voting_deadline_ts,
        "traitors_count": n_traitors,
        "tasks_per_traitor": room.tasks_per_traitor,
        "players": [
            {
                "pid": p.pid,
                "name": p.name,
                "me": me is not None and p is me,
                "online": p.ws is not None,
                "tasks_ready": p.tasks_ready,
                "voted": p.voted,
            }
            for p in room.players.values()
        ],
    }

    if is_host:
        state["traitors"] = n_traitors

    if room.phase == "tasks":
        state["ready_count"] = sum(1 for p in room.players.values() if p.tasks_ready)
        state["collected_tasks_count"] = sum(len(p.submitted_tasks) for p in room.players.values())
        if me is not None:
            state["my_submitted_tasks"] = me.submitted_tasks
            state["my_tasks_ready"] = me.tasks_ready
        else:
            state["my_submitted_tasks"] = []
            state["my_tasks_ready"] = True

    elif room.phase in ("night", "voting"):
        if is_host:
            state["role"] = "host"
        elif me is not None:
            state["role"] = me.role
            if me.role == "traitor":
                state["my_tasks"] = me.assigned_tasks
                state["fellow_traitors"] = [
                    {"pid": p.pid, "name": p.name, "me": p is me}
                    for p in room.players.values()
                    if p.role == "traitor"
                ]
        if room.phase == "voting":
            state["voted_count"] = sum(1 for p in room.players.values() if p.voted)
            if me is not None:
                state["my_votes"] = me.votes
                state["my_voted"] = me.voted
            else:
                state["my_votes"] = []
                state["my_voted"] = True

    elif room.phase == "results":
        state["role"] = "host" if is_host else (me.role if me is not None else "loyal")
        state["results"] = compute_results(room)

    return state


async def broadcast(room: Room) -> None:
    """Invia all'host e a ogni giocatore collegato lo stato personalizzato per il suo ruolo."""
    room.last_active = time.time()
    save_rooms()
    if room.host_ws is not None:
        try:
            await room.host_ws.send_json(build_state_for(room, me=None, is_host=True))
        except (ConnectionError, RuntimeError):
            pass
    for me in list(room.online):
        if me.ws is None:
            continue
        try:
            await me.ws.send_json(build_state_for(room, me=me, is_host=False))
        except (ConnectionError, RuntimeError):
            pass


def start_tasks_phase(room: Room) -> tuple[bool, str]:
    if len(room.players) < 2:
        return False, "Servono almeno 2 invitati per iniziare."
    room.traitors = min(max(1, room.traitors), room.max_traitors)
    room.tasks_per_traitor = min(max(1, room.tasks_per_traitor), MAX_TASKS_PER_TRAITOR)
    for p in room.players.values():
        p.submitted_tasks = []
        p.tasks_ready = False
        p.role = "loyal"
        p.assigned_tasks = []
        p.votes = []
        p.voted = False
    room.voting_deadline_ts = None
    room.phase = "tasks"
    return True, ""


def start_night_phase(room: Room) -> tuple[bool, str]:
    players_list = list(room.players.values())
    if len(players_list) < 2:
        return False, "Servono almeno 2 invitati."

    total_submitted = sum(len(p.submitted_tasks) for p in players_list)
    if total_submitted == 0:
        return False, "Serve almeno una task inviata dagli invitati prima di iniziare."

    rng = secrets.SystemRandom()
    num_traitors = min(max(1, room.traitors), len(players_list) - 1)
    room.traitors = num_traitors
    k_tasks = min(max(1, room.tasks_per_traitor), MAX_TASKS_PER_TRAITOR)

    chosen_traitors = set(p.token for p in rng.sample(players_list, num_traitors))
    for p in players_list:
        p.role = "traitor" if p.token in chosen_traitors else "loyal"
        p.assigned_tasks = []
        p.votes = []
        p.voted = False

    # Calderone di tutte le task proposte dai giocatori: (author_token, testo)
    pool: list[tuple[str, str]] = []
    for p in players_list:
        for t in p.submitted_tasks:
            pool.append((p.token, t))
    rng.shuffle(pool)

    # Traccia quante volte ogni entry del pool è stata assegnata per distribuirle senza doppioni
    usage_counts = [0] * len(pool)

    traitor_players = [p for p in players_list if p.role == "traitor"]
    rng.shuffle(traitor_players)

    for tr in traitor_players:
        picked_texts: list[str] = []
        picked_lower: set[str] = set()

        # Priorità 1: task scritte da ALTRI giocatori, preferendo quelle non ancora assegnate ad altri traditori
        other_indices = [
            idx for idx, (author_tok, _) in enumerate(pool) if author_tok != tr.token
        ]
        other_indices.sort(key=lambda idx: (usage_counts[idx], rng.random()))
        for idx in other_indices:
            if len(picked_texts) >= k_tasks:
                break
            txt = pool[idx][1]
            if txt.casefold() not in picked_lower:
                picked_texts.append(txt)
                picked_lower.add(txt.casefold())
                usage_counts[idx] += 1

        # Priorità 2 (solo se il gruppo è piccolissimo e le task altrui non bastano): task dal pool generale
        if len(picked_texts) < k_tasks:
            all_indices = list(range(len(pool)))
            all_indices.sort(key=lambda idx: (usage_counts[idx], rng.random()))
            for idx in all_indices:
                if len(picked_texts) >= k_tasks:
                    break
                txt = pool[idx][1]
                if txt.casefold() not in picked_lower:
                    picked_texts.append(txt)
                    picked_lower.add(txt.casefold())
                    usage_counts[idx] += 1

        # Priorità 3 (caso limite es. test in 2 giocatori con 1 task a testa ma host chiede 4 task):
        # completa fino al numero richiesto dall'host pescando dal pool di riserva
        while len(picked_texts) < k_tasks:
            extra = pick_fallback_task(picked_texts)
            picked_texts.append(extra)
            picked_lower.add(extra.casefold())

        tr.assigned_tasks = [
            {"id": f"t{i + 1}", "text": txt, "done": False, "report": ""}
            for i, txt in enumerate(picked_texts)
        ]

    room.voting_deadline_ts = compute_next_occurrence_ts(room.vote_time)
    room.phase = "night"
    return True, ""


def sanitize_submitted_tasks(raw_tasks) -> tuple[list[str] | None, str]:
    """Valida da 1 a 3 task inviate dal giocatore (nessun riempimento automatico!)."""
    if not isinstance(raw_tasks, list):
        return None, "Formato task non valido."
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw_tasks[:MAX_TASKS_PER_PLAYER]:
        if not isinstance(item, str):
            continue
        txt = " ".join(item.split()).strip()
        if not txt:
            continue
        if len(txt) > MAX_TASK_CHARS:
            return None, f"Ogni task può avere al massimo {MAX_TASK_CHARS} caratteri."
        key = txt.casefold()
        if key not in seen:
            seen.add(key)
            cleaned.append(txt)
    if len(cleaned) < 1:
        return None, "Inserisci almeno una task (scritta da te o generata con l'AI)."
    return cleaned, ""


async def create_room(request: web.Request) -> web.Response:
    while True:
        code = "".join(secrets.choice(CODE_CHARS) for _ in range(CODE_LENGTH))
        if code not in rooms:
            break
    room = rooms[code] = Room(code, host_token=secrets.token_urlsafe(16))
    save_rooms()
    return web.json_response({"code": code, "token": room.host_token, "is_host": True})


async def check_room(request: web.Request) -> web.Response:
    code = request.match_info["code"].upper()
    room = rooms.get(code)
    if room is None:
        return web.json_response({"error": "Nessuna stanza con questo codice."}, status=404)
    return web.json_response({"code": code, "phase": room.phase})


async def api_generate_task(request: web.Request) -> web.Response:
    """Genera UNA singola task tramite Gemini API (con fallback offline) su richiesta del giocatore."""
    try:
        body = await request.json()
    except ValueError:
        body = {}
    code = str(body.get("code") or "").upper()
    client_exclude = body.get("exclude") if isinstance(body.get("exclude"), list) else []
    exclude: list[str] = [str(x) for x in client_exclude if isinstance(x, str)]

    room = rooms.get(code)
    if room is not None:
        for p in room.players.values():
            exclude.extend(p.submitted_tasks)

    task_text, source = await generate_party_task(exclude=exclude)
    return web.json_response({"task": task_text, "source": source})


def join_player(room: Room, data: dict) -> tuple[Player | None, str | None]:
    """Registra o riconnette un invitato giocante (l'host non entra mai in room.players)."""
    token = str(data.get("token") or "")
    if token and token in room.kicked_tokens:
        return None, "Sei stato espulso dalla stanza dall'host."
    if token and token in room.players:
        return room.players[token], None

    name = " ".join(str(data.get("name", "")).split())
    if not name:
        return None, "Inserisci il tuo nome."
    if len(name) > MAX_NAME:
        return None, f"Il nome può avere al massimo {MAX_NAME} caratteri."

    same_name = next(
        (p for p in room.players.values() if p.name.casefold() == name.casefold()),
        None,
    )
    if same_name is not None:
        if same_name.ws is not None:
            return None, "Questo nome è già stato preso."
        # Era scollegato (es. ha chiuso il browser): rientrando con lo stesso nome recupera ruolo e task!
        return same_name, None

    if room.phase not in ("lobby", "setup"):
        return (
            None,
            "La partita è già iniziata! Se eri già dentro, scrivi esattamente il nome che avevi scelto.",
        )

    new_token = secrets.token_urlsafe(16)
    while new_token == room.host_token or new_token in room.players:
        new_token = secrets.token_urlsafe(16)
    pid = secrets.token_hex(4)
    player = room.players[new_token] = Player(token=new_token, pid=pid, name=name)
    return player, None


def reset_room_to_lobby(room: Room) -> None:
    """Riporta la stanza in lobby mantenendo gli invitati rimasti."""
    for p in room.players.values():
        p.submitted_tasks = []
        p.tasks_ready = False
        p.role = "loyal"
        p.assigned_tasks = []
        p.votes = []
        p.voted = False
    room.voting_deadline_ts = None
    room.phase = "lobby"
    room.traitors = max(1, min(room.traitors or 1, room.max_traitors))


def kick_player_from_room(room: Room, target_pid: str) -> tuple[bool, str]:
    """Espelle un invitato in qualsiasi fase della partita, aggiornando conteggi e condizioni di fine."""
    target = next((p for p in room.players.values() if p.pid == target_pid), None)
    if target is None:
        return False, ""

    old_ws, target.ws = target.ws, None
    del room.players[target.token]
    room.kicked_tokens.add(target.token)
    if old_ws is not None:
        asyncio.create_task(old_ws.close(code=4001))

    if room.phase in ("lobby", "setup"):
        room.traitors = max(1, min(room.traitors, room.max_traitors))
        return True, ""

    if room.phase == "tasks":
        room.traitors = max(1, min(room.traitors, room.max_traitors))
        if len(room.players) < 2:
            reset_room_to_lobby(room)
            return True, ""
        total_submitted = sum(len(p.submitted_tasks) for p in room.players.values())
        if all(p.tasks_ready for p in room.players.values()) and total_submitted > 0:
            start_night_phase(room)
        return True, ""

    if room.phase in ("night", "voting"):
        if len(room.players) < 2:
            reset_room_to_lobby(room)
            return True, ""
        actual_traitors = sum(1 for p in room.players.values() if p.role == "traitor")
        actual_loyals = len(room.players) - actual_traitors
        if actual_loyals == 0:
            reset_room_to_lobby(room)
            return True, ""
        if actual_traitors == 0:
            room.traitors = 0
            room.phase = "results"
            return True, ""

        room.traitors = actual_traitors
        if room.phase == "voting":
            for p in room.players.values():
                if target.pid in p.votes:
                    p.votes = [pid for pid in p.votes if pid != target.pid]
                if p.voted:
                    if len(p.votes) > room.traitors:
                        p.votes = p.votes[:room.traitors]
                    elif len(p.votes) < room.traitors:
                        p.voted = False
            if all(p.voted for p in room.players.values()):
                room.phase = "results"
        return True, ""

    if room.phase == "results":
        room.traitors = max(1, min(room.traitors or 1, room.max_traitors))
        return True, ""

    return True, ""


def handle_host_action(room: Room, data: dict) -> tuple[bool, str]:
    """Applica un'azione riservata all'host. Restituisce (modificato, eventuale_errore)."""
    kind = data.get("type")

    if kind == "open_setup" and room.phase == "lobby":
        room.phase = "setup"
        return True, ""

    if kind == "close_setup" and room.phase == "setup":
        room.phase = "lobby"
        return True, ""

    if kind == "kick_player":
        return kick_player_from_room(room, str(data.get("pid") or ""))

    if kind == "set_traitors" and room.phase == "setup":
        value = data.get("traitors")
        if type(value) is not int or not 1 <= value <= room.max_traitors:
            return False, ""
        room.traitors = value
        return True, ""

    if kind == "set_tasks_per_traitor" and room.phase == "setup":
        value = data.get("tasks_per_traitor")
        if type(value) is not int or not 1 <= value <= MAX_TASKS_PER_TRAITOR:
            return False, ""
        room.tasks_per_traitor = value
        return True, ""

    if kind == "set_vote_time" and room.phase == "setup":
        value = str(data.get("vote_time") or "").strip()
        if not TIME_RE.match(value):
            return False, "Orario non valido (usa HH:MM)."
        room.vote_time = value
        return True, ""

    if kind == "start_tasks" and room.phase in ("lobby", "setup"):
        return start_tasks_phase(room)

    if kind == "force_start_night" and room.phase == "tasks":
        return start_night_phase(room)

    if kind == "start_voting_now" and room.phase == "night":
        room.phase = "voting"
        return True, ""

    if kind == "extend_time" and room.phase == "night":
        minutes = data.get("minutes", 10)
        if type(minutes) is int and -60 <= minutes <= 120:
            base = room.voting_deadline_ts or time.time()
            room.voting_deadline_ts = max(time.time() + 30, base + minutes * 60)
            return True, ""
        return False, ""

    if kind == "finish_voting" and room.phase == "voting":
        room.phase = "results"
        return True, ""

    if kind == "play_again" and room.phase == "results":
        reset_room_to_lobby(room)
        return True, ""

    return False, ""


def handle_player_action(room: Room, player: Player, data: dict) -> tuple[bool, str]:
    """Azioni disponibili a tutti gli invitati giocanti (invio task, spunta task traditore, voto)."""
    kind = data.get("type")

    if kind == "submit_tasks" and room.phase == "tasks":
        tasks, err = sanitize_submitted_tasks(data.get("tasks"))
        if err or tasks is None:
            return False, err
        player.submitted_tasks = tasks
        player.tasks_ready = True
        # Se tutti gli invitati nella stanza hanno confermato, parte subito la notte!
        if all(p.tasks_ready for p in room.players.values()) and len(room.players) >= 2:
            start_night_phase(room)
        return True, ""

    if kind == "edit_tasks" and room.phase == "tasks":
        player.tasks_ready = False
        return True, ""

    if kind == "toggle_task" and room.phase == "night" and player.role == "traitor":
        task_id = str(data.get("task_id") or "")
        for t in player.assigned_tasks:
            if t.get("id") == task_id:
                t["done"] = not bool(t.get("done"))
                return True, ""
        return False, ""

    if kind == "cast_votes" and room.phase == "voting":
        raw_targets = data.get("targets")
        if not isinstance(raw_targets, list):
            return False, "Selezione voti non valida."
        n_required = min(room.traitors, room.max_traitors)
        valid_pids = {p.pid for p in room.players.values() if p.pid != player.pid}
        chosen: list[str] = []
        for pid in raw_targets:
            if isinstance(pid, str) and pid in valid_pids and pid not in chosen:
                chosen.append(pid)
        if len(chosen) != n_required:
            parola = "sospettato" if n_required == 1 else "sospettati diversi"
            return False, f"Devi selezionare esattamente {n_required} {parola}."
        player.votes = chosen
        player.voted = True
        if all(p.voted for p in room.players.values()):
            room.phase = "results"
        return True, ""

    return False, ""


async def close_room_by_host(room: Room) -> None:
    """Chiude definitivamente la stanza quando l'host esce volontariamente."""
    rooms.pop(room.code, None)
    save_rooms()
    for p in list(room.players.values()):
        if p.ws is not None:
            asyncio.create_task(p.ws.close(code=4002))


async def websocket(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse(heartbeat=20, max_msg_size=16384)
    await ws.prepare(request)
    room: Room | None = None
    player: Player | None = None
    is_host_conn = False
    try:
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                data = json.loads(msg.data)
            except ValueError:
                continue
            if not isinstance(data, dict):
                continue

            if data.get("type") == "join" and player is None and not is_host_conn:
                target_room = rooms.get(str(data.get("code", "")).upper())
                if target_room is None:
                    await ws.send_json({"type": "error", "message": "Questa stanza non esiste più."})
                    continue

                token = str(data.get("token") or "")
                if token and token == target_room.host_token:
                    room = target_room
                    is_host_conn = True
                    old, room.host_ws = room.host_ws, ws
                    await ws.send_json({
                        "type": "joined",
                        "token": room.host_token,
                        "name": "Host",
                        "is_host": True,
                    })
                    if old is not None:
                        asyncio.create_task(old.close(code=4000))
                    await broadcast(room)
                else:
                    joined_player, error = join_player(target_room, data)
                    if error or joined_player is None:
                        await ws.send_json({"type": "error", "message": error or "Errore."})
                        continue
                    room = target_room
                    player = joined_player
                    old, player.ws = player.ws, ws
                    await ws.send_json({
                        "type": "joined",
                        "token": player.token,
                        "name": player.name,
                        "is_host": False,
                    })
                    if old is not None:
                        asyncio.create_task(old.close(code=4000))
                    await broadcast(room)

            elif data.get("type") == "leave" and room is not None:
                if is_host_conn:
                    await close_room_by_host(room)
                elif player is not None and room.phase in ("lobby", "setup"):
                    room.players.pop(player.token, None)
                    room.traitors = min(room.traitors, room.max_traitors)
                break

            elif is_host_conn and room is not None:
                changed, err = handle_host_action(room, data)
                if err:
                    await ws.send_json({"type": "action_error", "message": err})
                elif changed:
                    await broadcast(room)

            elif player is not None and room is not None:
                if (
                    data.get("type") == "set_task_report"
                    and room.phase == "night"
                    and player.role == "traitor"
                ):
                    task_id = str(data.get("task_id") or "")
                    raw_report = str(data.get("report") or "")
                    cleaned_report = " ".join(raw_report.split()).strip()[:MAX_REPORT_CHARS]
                    for t in player.assigned_tasks:
                        if t.get("id") == task_id:
                            t["report"] = cleaned_report
                            room.last_active = time.time()
                            save_rooms()
                            await ws.send_json({
                                "type": "report_saved",
                                "task_id": task_id,
                                "report": cleaned_report,
                            })
                            break
                    continue

                changed, err = handle_player_action(room, player, data)
                if err:
                    await ws.send_json({"type": "action_error", "message": err})
                elif changed:
                    await broadcast(room)
    finally:
        if is_host_conn and room is not None:
            was_attached = room.host_ws is ws
            if was_attached:
                room.host_ws = None
            room.last_active = time.time()
            if was_attached and room.code in rooms:
                await broadcast(room)
        elif player is not None and room is not None:
            was_attached = player.ws is ws
            if was_attached:
                player.ws = None
            room.last_active = time.time()
            if was_attached and room.code in rooms:
                await broadcast(room)
    await ws.close()
    return ws


async def background_ticker() -> None:
    """Controlla ogni secondo la scadenza delle 01:00 per aprire le votazioni e pulisce le stanze vecchie."""
    last_cleanup = time.time()
    while True:
        await asyncio.sleep(1)
        now = time.time()

        for room in list(rooms.values()):
            if (
                room.phase == "night"
                and room.voting_deadline_ts is not None
                and now >= room.voting_deadline_ts
            ):
                room.phase = "voting"
                await broadcast(room)

        if now - last_cleanup >= 60:
            last_cleanup = now
            dirty = False
            for room in list(rooms.values()):
                if room.has_connections:
                    room.last_active = now
                elif now - room.last_active > ROOM_TTL:
                    del rooms[room.code]
                    dirty = True
            if dirty:
                save_rooms()


async def background_context(app: web.Application):
    load_rooms()
    task = asyncio.create_task(background_ticker())
    yield
    task.cancel()
    save_rooms()


async def index(request: web.Request) -> web.FileResponse:
    return web.FileResponse(STATIC / "index.html")


async def no_stale_cache(request: web.Request, response: web.StreamResponse) -> None:
    response.headers["Cache-Control"] = "no-cache"


def make_app() -> web.Application:
    app = web.Application()
    app.on_response_prepare.append(no_stale_cache)
    app.cleanup_ctx.append(background_context)
    app.add_routes([
        web.get("/", index),
        web.post("/api/rooms", create_room),
        web.get("/api/rooms/{code}", check_room),
        web.post("/api/generate-task", api_generate_task),
        web.get("/ws", websocket),
        web.static("/static", STATIC),
    ])
    return app


def lan_ip() -> str:
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(("192.0.2.1", 9))
            return s.getsockname()[0]
        except OSError:
            return "127.0.0.1"


if __name__ == "__main__":
    has_gemini = bool(load_api_key())
    print("=== The Traitors - Capodanno Edition ===")
    print(f"Su questo computer:         http://localhost:{PORT}")
    print(f"Da telefono (stesso Wi-Fi): http://{lan_ip()}:{PORT}")
    if has_gemini:
        print("AI Task Generator:          Gemini API attiva (GEMINI_API_KEY trovata)")
    else:
        print("AI Task Generator:          Modalità fallback locale (imposta GEMINI_API_KEY in .env per Gemini)")
    print("Ctrl+C per fermare")
    web.run_app(make_app(), port=PORT, print=None)
