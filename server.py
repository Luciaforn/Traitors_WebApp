"""Server del gioco Traditori e Leali: stanze in memoria + WebSocket."""
import asyncio
import json
import secrets
import socket
import time
from dataclasses import dataclass, field
from pathlib import Path

from aiohttp import WSMsgType, web

STATIC = Path(__file__).parent / "static"
PORT = 8000
# Senza caratteri che si confondono a voce o a vista (I/1, O/0)
CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ"
CODE_LENGTH = 4
MAX_NAME = 20
ROOM_TTL = 60 * 60  # una stanza senza nessuno collegato dura un'ora


@dataclass
class Player:
    token: str  # segreto: identifica il giocatore se ricarica la pagina
    name: str
    ws: web.WebSocketResponse | None = None


@dataclass
class Room:
    code: str
    host_token: str
    phase: str = "lobby"  # "lobby" (lista giocatori) o "setup" (impostazioni)
    traitors: int = 1
    players: dict[str, Player] = field(default_factory=dict)
    last_active: float = field(default_factory=time.monotonic)

    @property
    def online(self):
        """Solo i giocatori collegati: gli altri non si vedono, ma possono rientrare."""
        return [p for p in self.players.values() if p.ws is not None]

    @property
    def max_traitors(self):
        """Deve restare almeno un leale."""
        return max(1, len(self.online) - 1)


rooms: dict[str, Room] = {}


async def create_room(request):
    while True:
        code = "".join(secrets.choice(CODE_CHARS) for _ in range(CODE_LENGTH))
        if code not in rooms:
            break
    room = rooms[code] = Room(code, host_token=secrets.token_urlsafe(16))
    return web.json_response({"code": code, "token": room.host_token})


async def check_room(request):
    code = request.match_info["code"].upper()
    if code not in rooms:
        return web.json_response({"error": "Nessuna stanza con questo codice."}, status=404)
    return web.json_response({"code": code})


async def broadcast(room):
    """Manda a ogni giocatore collegato lo stato della stanza dal suo punto di vista."""
    for me in room.online:
        if me.ws is None:  # scollegato mentre avvisavamo gli altri
            continue
        state = {
            "type": "state",
            "code": room.code,
            "phase": room.phase,
            "players": [
                {
                    "name": p.name,
                    "host": p.token == room.host_token,
                    "me": p is me,
                }
                for p in room.online
            ],
        }
        if me.token == room.host_token:
            # Le impostazioni le vede solo l'host. La sua scelta resta salvata: se
            # qualcuno si scollega per un attimo, al rientro torna il numero di prima
            state["traitors"] = min(room.traitors, room.max_traitors)
        try:
            await me.ws.send_json(state)
        except (ConnectionError, RuntimeError):
            pass  # si sta scollegando: ci pensa il suo handler


def join(data):
    """Restituisce (stanza, giocatore, None) oppure (None, None, errore)."""
    room = rooms.get(str(data.get("code", "")).upper())
    if room is None:
        return None, None, "Questa stanza non esiste più."
    token = str(data.get("token") or "")
    if token in room.players:
        return room, room.players[token], None

    name = " ".join(str(data.get("name", "")).split())
    if not name:
        return None, None, "Inserisci il tuo nome."
    if len(name) > MAX_NAME:
        return None, None, f"Il nome può avere al massimo {MAX_NAME} caratteri."
    if token != room.host_token:
        token = secrets.token_urlsafe(16)
    same_name = next((p for p in room.players.values() if p.name.casefold() == name.casefold()), None)
    if same_name:
        if same_name.ws is not None:
            return None, None, "Questo nome è già stato preso."
        # era scollegato: chi rientra con lo stesso nome prende il suo posto
        del room.players[same_name.token]
        if same_name.token == room.host_token:
            room.host_token = token
    player = room.players[token] = Player(token, name)
    return room, player, None


def host_action(room, data):
    """Applica un'azione riservata all'host. Restituisce True se è valida."""
    kind = data.get("type")
    if kind == "open_setup" and room.phase == "lobby":
        room.phase = "setup"
    elif kind == "close_setup" and room.phase == "setup":
        room.phase = "lobby"
    elif kind == "set_traitors" and room.phase == "setup":
        value = data.get("traitors")
        if type(value) is not int or not 1 <= value <= room.max_traitors:
            return False
        room.traitors = value
    else:
        return False
    return True


async def websocket(request):
    ws = web.WebSocketResponse(heartbeat=20, max_msg_size=4096)
    await ws.prepare(request)
    room = player = None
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

            if data.get("type") == "join" and player is None:
                room, player, error = join(data)
                if error:
                    await ws.send_json({"type": "error", "message": error})
                    continue
                old, player.ws = player.ws, ws
                await ws.send_json({"type": "joined", "token": player.token})
                if old is not None:
                    # non attendiamo: la vecchia connessione potrebbe essere morta
                    asyncio.create_task(old.close(code=4000))
                await broadcast(room)

            elif data.get("type") == "leave" and player is not None:
                room.players.pop(player.token, None)
                if player.token == room.host_token and room.players:
                    room.host_token = (room.online or list(room.players.values()))[0].token
                break

            elif player is not None and player.token == room.host_token:
                if host_action(room, data):
                    await broadcast(room)
    finally:
        if player is not None:
            if player.ws is ws:
                player.ws = None
            room.last_active = time.monotonic()
            await broadcast(room)
    await ws.close()
    return ws


async def cleanup_rooms():
    while True:
        await asyncio.sleep(60)
        now = time.monotonic()
        for room in list(rooms.values()):
            if any(p.ws for p in room.players.values()):
                room.last_active = now
            elif now - room.last_active > ROOM_TTL:
                del rooms[room.code]


async def cleanup_context(app):
    task = asyncio.create_task(cleanup_rooms())
    yield
    task.cancel()


async def index(request):
    return web.FileResponse(STATIC / "index.html")


async def no_stale_cache(request, response):
    # Il browser ricontrolla i file a ogni visita, così gli aggiornamenti si vedono subito
    response.headers["Cache-Control"] = "no-cache"


def make_app():
    app = web.Application()
    app.on_response_prepare.append(no_stale_cache)
    app.cleanup_ctx.append(cleanup_context)
    app.add_routes([
        web.get("/", index),
        web.post("/api/rooms", create_room),
        web.get("/api/rooms/{code}", check_room),
        web.get("/ws", websocket),
        web.static("/static", STATIC),
    ])
    return app


def lan_ip():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(("192.0.2.1", 9))  # UDP: non invia nulla, sceglie solo l'interfaccia
            return s.getsockname()[0]
        except OSError:
            return "127.0.0.1"


if __name__ == "__main__":
    print(f"Su questo computer:       http://localhost:{PORT}")
    print(f"Da telefono (stesso Wi-Fi): http://{lan_ip()}:{PORT}")
    print("Ctrl+C per fermare")
    web.run_app(make_app(), port=PORT, print=None)
