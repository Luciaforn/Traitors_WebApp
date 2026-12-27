"""Generazione di task a tema festa di Capodanno tramite Google Gemini API (con fallback offline)."""
import os
import random
from pathlib import Path

import aiohttp

ENV_FILE = Path(__file__).parent / ".env"
GEMINI_MODEL = "gemini-2.5-flash"
GEMINI_URL = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent"
MAX_TASK_LEN = 140

# Pool locale di emergenza: usato se manca GEMINI_API_KEY o se cade internet durante la festa
FALLBACK_TASKS = [
    "Fai pronunciare la parola 'lenticchie' a due invitati diversi in meno di 5 minuti.",
    "Convinci qualcuno a fare un brindisi dedicato a una cosa assurda successa quest'anno.",
    "Scatta un selfie con almeno 4 invitati senza dire che ti serve per il gioco.",
    "Chiedi a tre persone diverse qual è il loro buon proposito più improbabile per l'anno nuovo.",
    "Fai cambiare canzone o alzare il volume della musica convincendo qualcun altro a chiederlo.",
    "Riesci a farti passare da bere da due persone diverse nell'arco di 15 minuti.",
    "Inizia un applauso spontaneo e fai unire almeno altre 3 persone.",
    "Siediti in tre posti diversi della stanza nell'arco di 20 minuti conversando con chi hai vicino.",
    "Fai indovinare a qualcuno il segno zodiacale sbagliato su di te e reggi il gioco per 2 minuti.",
    "Convinci qualcuno ad assaggiare un dolce o uno stuzzichino dicendo che è incredibile.",
    "Chiedi a due invitati di raccontarti come si sono conosciuti con l'organizzatore della festa.",
    "Fai dire la parola 'spumante' a qualcuno senza nominarla tu per primo.",
    "Proponi una foto di gruppo e fai mettere tutti in una posa buffa.",
    "Infila in una conversazione normale il nome di una città straniera per 3 volte senza farti scoprire.",
    "Fai controllare l'ora sul telefono a due persone diverse chiedendo quanto manca a mezzanotte.",
    "Convinci un invitato a raccontare il suo peggior Capodanno passato.",
    "Scambia il tuo bicchiere vuoto appoggiandolo vicino a qualcuno e chiedendogli dove hai messo il tuo.",
    "Fai fare un pronostico calcistico o musicale per il nuovo anno a due invitati.",
    "Complimentati in modo teatrale per l'outfit di tre invitati diversi.",
    "Fai dire a qualcuno 'quest'anno vola' o 'è volato quest'anno'.",
    "Riesci a far ridere tre persone raccontando un aneddoto imbarazzante (anche inventato).",
    "Chiedi consiglio su un film o una serie TV a due persone e prendi nota sul telefono.",
    "Convinci qualcuno a ballare o muoversi a tempo con te per almeno 15 secondi.",
    "Fai toccare ferro o fare un gesto portafortuna a un altro invitato.",
    "Chiedi a qualcuno di tenerti il bicchiere per 30 secondi mentre fingi di cercare qualcosa in tasca.",
    "Inizia un mini sondaggio tra 4 persone: 'Meglio pandoro o panettone?' e difendi il perdente.",
    "Fai nominare Sanremo a un invitato senza dire tu la parola 'Sanremo'.",
    "Riesci a farti spiegare le regole di questo gioco da un altro invitato fingendo un dubbio.",
    "Convinci qualcuno ad affacciarsi alla finestra o al balcone con una scusa qualsiasi.",
    "Fai fare un brindisi incrociando le braccia con un altro invitato.",
    "Parla per 2 minuti con qualcuno tenendo entrambe le mani dietro la schiena.",
    "Chiedi a tre persone che ore sono nell'arco di mezz'ora.",
    "Fai dire a qualcuno il nome di un colore rosso senza nominare tu i colori.",
    "Convinci due persone che non stanno parlando tra loro a entrare nella stessa conversazione.",
    "Fai raccontare a qualcuno cosa ha mangiato a Natale.",
    "Riesci a dare il cinque ('high five') a tre invitati diversi con scuse credibili.",
    "Fai scegliere a un invitato un numero fortunato per l'anno nuovo tra 1 e 90.",
    "Dì 'ottima osservazione!' almeno 3 volte in conversazioni diverse senza ridere.",
    "Convinci qualcuno a fare una previsione assurda su cosa succederà nel nuovo anno.",
    "Fai assaggiare o offrire delle patatine/stuzzichini da qualcuno ad almeno altri due invitati.",
]


def load_api_key() -> str:
    """Legge GEMINI_API_KEY dalle variabili d'ambiente o dal file .env locale."""
    key = os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or ""
    if key.strip():
        return key.strip()
    if ENV_FILE.exists():
        try:
            for raw in ENV_FILE.read_text(encoding="utf-8").splitlines():
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                if k.strip() in ("GEMINI_API_KEY", "GOOGLE_API_KEY"):
                    val = v.strip().strip('"').strip("'")
                    if val:
                        return val
        except OSError:
            pass
    return ""


def _clean_task_text(text: str) -> str:
    text = " ".join(text.strip().splitlines())
    text = text.strip(" \"'“”«»-*•")
    if text.lower().startswith("task:"):
        text = text[5:].strip()
    if len(text) > MAX_TASK_LEN:
        text = text[: MAX_TASK_LEN - 1].rsplit(" ", 1)[0] + "…"
    return text


def pick_fallback_task(exclude: list[str] | None = None) -> str:
    excluded = {t.strip().casefold() for t in (exclude or []) if t}
    available = [t for t in FALLBACK_TASKS if t.casefold() not in excluded]
    pool = available or FALLBACK_TASKS
    return random.choice(pool)


async def generate_party_task(exclude: list[str] | None = None) -> tuple[str, str]:
    """
    Genera UNA singola task di Capodanno.
    Restituisce (testo_task, sorgente) dove sorgente è 'gemini' oppure 'fallback'.
    """
    api_key = load_api_key()
    excluded_list = [t.strip() for t in (exclude or []) if t and t.strip()]

    if api_key:
        avoid_clause = ""
        if excluded_list:
            sample = excluded_list[-12:]
            avoid_clause = "\nEvita idee simili a queste già usate:\n- " + "\n- ".join(sample)

        prompt = (
            "Sei l'autore di un party game dal vivo ispirato a 'The Traitors' per una festa di Capodanno "
            "in casa con circa 20 amici. Genera UNA SOLA task segreta in italiano che un Traditore deve "
            "compiere dal vivo entro l'una di notte senza farsi scoprire.\n"
            "Regole obbligatorie:\n"
            "- Deve essere divertente, sociale, discreta ma osservabile dagli altri se non si fa attenzione.\n"
            "- Non deve essere pericolosa, offensiva, volgare, né costringere a bere alcolici.\n"
            "- Non deve richiedere oggetti specifici che potrebbero non esserci in una casa normale.\n"
            "- Massimo 120 caratteri, una sola frase diretta all'imperativo (es. 'Convinci qualcuno a...').\n"
            "- Rispondi SOLO con il testo della task, senza virgolette, elenchi o prefissi."
            f"{avoid_clause}"
        )

        payload = {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {
                "temperature": 1.1,
                "maxOutputTokens": 120,
            },
        }
        timeout = aiohttp.ClientTimeout(total=6)
        try:
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.post(
                    GEMINI_URL,
                    params={"key": api_key},
                    json=payload,
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        candidates = data.get("candidates") or []
                        if candidates:
                            parts = candidates[0].get("content", {}).get("parts") or []
                            raw = "".join(p.get("text", "") for p in parts)
                            cleaned = _clean_task_text(raw)
                            if len(cleaned) >= 12:
                                return cleaned, "gemini"
        except (aiohttp.ClientError, TimeoutError, ValueError, KeyError):
            pass

    return pick_fallback_task(excluded_list), "fallback"
