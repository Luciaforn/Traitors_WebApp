"""Generazione di task a tema festa di Capodanno tramite Google Gemini API (con fallback offline)."""
import os
import random
from pathlib import Path

import aiohttp

from fallback_tasks import FALLBACK_TASKS

ENV_FILE = Path(__file__).parent / ".env"
GEMINI_MODEL = "gemini-3.5-flash-lite"
GEMINI_URL = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent"
MAX_TASK_LEN = 140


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
                "maxOutputTokens": 512,
            },
        }
        timeout = aiohttp.ClientTimeout(total=10)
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
                            raw = "".join(p.get("text", "") for p in parts if not p.get("thought"))
                            cleaned = _clean_task_text(raw)
                            if len(cleaned) >= 12:
                                return cleaned, "gemini"
                        print(f"[AI] Risposta Gemini vuota o troppo corta: {data}")
                    else:
                        err_body = (await resp.text())[:300]
                        print(f"[AI] Errore Gemini HTTP {resp.status}: {err_body}")
        except (aiohttp.ClientError, TimeoutError, ValueError, KeyError) as exc:
            print(f"[AI] Eccezione chiamata Gemini: {exc!r}")

    return pick_fallback_task(excluded_list), "fallback"
