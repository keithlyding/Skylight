"""Mealie meal planning, via Home Assistant's Mealie integration.

Reads and writes go through the `mealie.*` services so Skylight reuses the
connection the user already configured. Two things those services don't
cover are done with the same Mealie URL/token from that config entry:
removing a meal-plan entry, and fetching recipe images for the tablet.
"""

from __future__ import annotations

import re
import time
from datetime import date, timedelta
from typing import Any

import aiohttp
import voluptuous as vol
from aiohttp import web

from homeassistant.components import websocket_api
from homeassistant.components.http import HomeAssistantView
from homeassistant.components.http.auth import async_sign_path
from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from . import security
from .const import DOMAIN

MEALIE = "mealie"
TIMEOUT = aiohttp.ClientTimeout(total=20)
RECIPE_ID = re.compile(r"^[0-9a-fA-F-]{8,64}$")
# Skylight row -> Mealie entry types shown in it (first one is used when adding).
SLOT_TYPES = {
    "breakfast": ["breakfast"],
    "lunch": ["lunch"],
    "dinner": ["dinner"],
    "snack": ["snack", "side", "dessert", "drink"],
}
TYPE_SLOT = {t: slot for slot, types in SLOT_TYPES.items() for t in types}


class MealieError(Exception):
    """Mealie is not set up or failed."""


def _entries(hass: HomeAssistant) -> list[ConfigEntry]:
    return [e for e in hass.config_entries.async_entries(MEALIE) if e.state is ConfigEntryState.LOADED]


def _entry(hass: HomeAssistant) -> ConfigEntry:
    entries = _entries(hass)
    if not entries:
        raise MealieError("Mealie isn't connected. Add the Mealie integration in Home Assistant first.")
    wanted = hass.data[DOMAIN]["store"].data["settings"].get("mealie_entry")
    return next((e for e in entries if e.entry_id == wanted), entries[0])


async def _service(hass: HomeAssistant, service: str, data: dict[str, Any], response: bool = True) -> Any:
    entry = _entry(hass)
    try:
        return await hass.services.async_call(
            MEALIE, service, {"config_entry_id": entry.entry_id, **data},
            blocking=True, return_response=response,
        )
    except (HomeAssistantError, vol.Invalid) as err:
        raise MealieError(str(err) or f"Mealie {service} failed") from err


def _sign(hass: HomeAssistant, path: str, token_id: str | None) -> str:
    return async_sign_path(hass, path, timedelta(hours=24), refresh_token_id=token_id)


def _recipe(hass: HomeAssistant, r: dict[str, Any] | None, token_id: str | None) -> dict[str, Any] | None:
    if not r:
        return None
    rid = r.get("recipe_id")
    return {
        "id": rid,
        "name": r.get("name"),
        "slug": r.get("slug"),
        "description": r.get("description") or "",
        "total_time": r.get("total_time"),
        "image": _sign(hass, f"/api/skylight/mealie/image/{rid}", token_id) if rid else None,
    }


async def _mealie_http(hass: HomeAssistant, method: str, path: str, json: Any = None) -> aiohttp.ClientResponse:
    entry = _entry(hass)
    host = entry.data["host"].rstrip("/")
    session = async_get_clientsession(hass, verify_ssl=entry.data.get("verify_ssl", True))
    return await session.request(
        method, f"{host}/{path}", json=json,
        headers={"Authorization": f"Bearer {entry.data['api_token']}"}, timeout=TIMEOUT,
    )


@callback
def async_register(hass: HomeAssistant) -> None:
    for cmd in (ws_info, ws_week, ws_recipes, ws_recipe, ws_set, ws_servings, ws_remove, ws_move, ws_update_note, ws_import, ws_browse, ws_organizers, ws_cook, ws_delete_recipe, ws_save_recipe):
        websocket_api.async_register_command(hass, cmd)
    hass.http.register_view(MealieImageView())


def _wrap(handler):
    """Turn MealieError into a websocket error."""

    async def run(hass, connection, msg):
        try:
            await handler(hass, connection, msg)
        except MealieError as err:
            connection.send_error(msg["id"], "mealie_error", str(err))

    return run


@websocket_api.websocket_command({vol.Required("type"): "skylight/mealie/info"})
@callback
def ws_info(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    entries = _entries(hass)
    connection.send_result(msg["id"], {
        "entries": [{"entry_id": e.entry_id, "title": e.title} for e in entries],
        "selected": _entry(hass).entry_id if entries else None,
    })


@websocket_api.websocket_command(
    {vol.Required("type"): "skylight/mealie/week", vol.Required("start"): str, vol.Required("end"): str}
)
@websocket_api.async_response
@_wrap
async def ws_week(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    res = await _service(hass, "get_mealplan", {"start_date": msg["start"], "end_date": msg["end"]})
    meals = []
    for m in res.get("mealplan", []):
        d = m.get("mealplan_date")
        meals.append({
            "id": m.get("mealplan_id"),
            "date": d.isoformat() if isinstance(d, date) else str(d),
            "type": str(m.get("entry_type")),
            "slot": TYPE_SLOT.get(str(m.get("entry_type")), "dinner"),
            "title": m.get("title") or "",
            "text": m.get("description") or "",
            "recipe": _recipe(hass, m.get("recipe"), connection.refresh_token_id),
            "servings": _planned_servings(hass, m.get("mealplan_id")),
        })
    connection.send_result(msg["id"], meals)


def _planned_servings(hass: HomeAssistant, plan_id: Any) -> float | None:
    """How many servings a planned meal is to be made for (set when it was added), if any."""
    store = hass.data.get(DOMAIN, {}).get("store")
    row = (store.data.get("meal_servings") or {}).get(str(plan_id)) if store and plan_id is not None else None
    return row.get("servings") if isinstance(row, dict) else None


def parse_query(query: str) -> tuple[list[str], list[str]]:
    """("exact phrases", words) from a search box, lowercased. Text in "quotes" is one phrase."""
    q = query.replace("\u201c", '"').replace("\u201d", '"').lower()
    phrases = [p.strip() for p in re.findall(r'"([^"]+)"', q) if p.strip()]
    rest = re.sub(r'"[^"]*"?', " ", q)
    return phrases, [w for w in re.findall(r"[\w'&-]+", rest) if w]


def _hits(text: str, terms: list[str]) -> int:
    """How many terms appear in text, each starting at a word (so "pie" finds "Pie" and "pies", not "recipe")."""
    return sum(1 for t in terms if re.search(r"(?<!\w)" + re.escape(t), text))


def rank_recipes(query: str, recipes: list[dict], content_ids: list[str], limit: int = 40) -> list[dict]:
    """Every search word in the title first ("pumpkin cookies" puts Pecan Pumpkin Chocolate Chip Cookies
    at the top), then every word across title and description, then titles with only some of the words,
    then Mealie's own ingredient/instruction matches. Within a tier: more title words, then a title that
    starts with the first word. Quoted phrases must appear exactly (in the title or description)."""
    phrases, words = parse_query(query)
    terms = phrases + words
    if not terms:
        return recipes[:limit]
    by_id = {r.get("id"): r for r in recipes}
    scored = []
    for r in recipes:
        name = str(r.get("name") or "").lower()
        both = name + " \n " + str(r.get("description") or "").lower()
        if phrases and _hits(both, phrases) != len(phrases):
            continue
        n_name, n_both = _hits(name, terms), _hits(both, terms)
        if n_name == len(terms):
            tier = 0
        elif n_both == len(terms):
            tier = 1
        elif n_name:
            tier = 2
        else:
            continue  # only some words, and only in the description: noise
        scored.append((tier, -n_name, 0 if name.startswith(terms[0]) else 1, name, r))
    scored.sort(key=lambda x: x[:4])
    out = [x[4] for x in scored]
    seen = {r.get("id") for r in out}
    for rid in content_ids:  # Mealie's full-text matches (ingredients, instructions)
        if rid not in seen and rid in by_id:
            out.append(by_id[rid]); seen.add(rid)
    return out[:limit]


def _summary_as_service(r: dict[str, Any]) -> dict[str, Any]:
    """A recipe from Mealie's own API in the shape the meal-plan service uses."""
    return {"recipe_id": r.get("id"), "name": r.get("name"), "slug": r.get("slug"),
            "description": r.get("description"), "total_time": r.get("totalTime") or r.get("total_time")}


ALL_RECIPES_CACHE = f"{DOMAIN}_mealie_all"


async def _newest(hass: HomeAssistant) -> tuple[Any, Any]:
    """(how many recipes, the newest one's id): changes the moment a recipe is added or removed."""
    data = await _mealie_json(hass, "api/recipes", {"page": 1, "perPage": 1, "orderBy": "created_at", "orderDirection": "desc"})
    if not isinstance(data, dict):
        return None, None
    items = data.get("items") or []
    return data.get("total"), items[0].get("id") if items else None


async def _all_recipes(hass: HomeAssistant) -> list[dict]:
    """Every recipe summary, read page by page (newer Mealie versions cap a page), cached for 5 minutes.
    A recipe added from a phone (Mealie's share shortcut) must be searchable at once, so a cached list is
    checked against the newest recipe and the count (one small request, at most every 10 s)."""
    hit = hass.data.get(ALL_RECIPES_CACHE)
    now = time.monotonic()
    if hit and now - hit[0] < 300:
        if now - hit[2] < 10:
            return hit[1]
        try:
            sig = await _newest(hass)
        except MealieError:
            return hit[1]
        if sig == hit[3]:
            hass.data[ALL_RECIPES_CACHE] = (hit[0], hit[1], now, sig)
            return hit[1]
    try:
        sig = await _newest(hass)
    except MealieError:
        sig = (None, None)
    items: list[dict] = []
    page = 1
    while page <= 50:  # 10,000 recipes is plenty
        data = await _mealie_json(hass, "api/recipes", {"page": page, "perPage": 200, "orderBy": "name", "orderDirection": "asc"})
        batch = data.get("items", []) if isinstance(data, dict) else []
        items.extend(batch)
        pages = data.get("total_pages") if isinstance(data, dict) else None
        if not batch or len(batch) < 200 or (isinstance(pages, int) and page >= pages):
            break
        page += 1
    hass.data[ALL_RECIPES_CACHE] = (time.monotonic(), items, time.monotonic(), sig)
    return items


@websocket_api.websocket_command(
    {vol.Required("type"): "skylight/mealie/recipes", vol.Optional("query", default=""): str}
)
@websocket_api.async_response
@_wrap
async def ws_recipes(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    query = msg["query"].strip()
    try:
        recipes = await _all_recipes(hass)
    except MealieError:
        recipes = None
    if recipes is None:  # Mealie's API not reachable directly: fall back to the integration's search
        data: dict[str, Any] = {"result_limit": 24}
        if query:
            data["search_terms"] = query
        try:
            res = await _service(hass, "get_recipes", data)
        except MealieError as err:
            if "no recipes" in str(err).lower():
                connection.send_result(msg["id"], [])
                return
            raise
        items = res.get("recipes", {}).get("items", [])
        if query:  # Mealie's own search is any-word: put the recipes with every word first
            top = rank_recipes(query, items, [], limit=len(items))
            items = top + [r for r in items if r not in top]
        connection.send_result(msg["id"], [_recipe(hass, r, connection.refresh_token_id) for r in items])
        return
    content: list[str] = []
    if query:
        try:
            found = await _mealie_json(hass, "api/recipes", {"search": query, "perPage": 40, "page": 1})
            content = [r.get("id") for r in found.get("items", [])]
        except MealieError:
            pass
    ranked = rank_recipes(query, recipes, content) if query else recipes[:24]
    connection.send_result(msg["id"], [_recipe(hass, _summary_as_service(r), connection.refresh_token_id) for r in ranked])


@websocket_api.websocket_command(
    {vol.Required("type"): "skylight/mealie/recipe", vol.Required("recipe_id"): str}
)
@websocket_api.async_response
@_wrap
async def ws_recipe(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    r = (await _service(hass, "get_recipe", {"recipe_id": msg["recipe_id"]}))["recipe"]
    out = _recipe(hass, r, connection.refresh_token_id)
    out["ingredients"] = [
        (i.get("display") or i.get("original_text") or i.get("note") or "").strip()
        for i in r.get("ingredients", [])
    ]
    out["ingredients"] = [i for i in out["ingredients"] if i]
    out["instructions"] = [s.get("text", "") for s in r.get("instructions", []) if s.get("text")]
    connection.send_result(msg["id"], out)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "skylight/mealie/set",
        vol.Required("date"): str,
        vol.Required("slot"): vol.In(list(SLOT_TYPES)),
        vol.Optional("recipe_id"): str,
        vol.Optional("note_title"): str,
        vol.Optional("note_text"): str,
        vol.Optional("random", default=False): bool,
        vol.Optional("servings"): vol.Any(None, vol.All(vol.Coerce(float), vol.Range(min=0.5, max=200))),
    }
)
@websocket_api.async_response
@_wrap
async def ws_set(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    base = {"date": msg["date"]}
    if msg["random"]:
        service = "set_random_mealplan"
    else:
        service = "set_mealplan"
        if msg.get("recipe_id"):
            base["recipe_id"] = msg["recipe_id"]
        elif msg.get("note_title"):
            base["note_title"] = msg["note_title"]
            if msg.get("note_text"):
                base["note_text"] = msg["note_text"]
        else:
            connection.send_error(msg["id"], "invalid", "Pick a recipe or type a note")
            return
    types = SLOT_TYPES[msg["slot"]]
    servings = msg.get("servings")
    res = None
    for i, entry_type in enumerate(types[:2]):
        try:
            # (the new entry's id is only needed, and only asked for, to remember its servings)
            res = await _service(hass, service, {**base, "entry_type": entry_type}, response=bool(servings))
            break
        except MealieError as err:
            # Mealie < 3.7 has no "snack" type; fall back to "side".
            if i == 0 and len(types) > 1 and isinstance(err.__cause__, ServiceValidationError):
                continue
            raise
    plan_id = ((res or {}).get("mealplan") or {}).get("mealplan_id") if isinstance(res, dict) else None
    if servings and plan_id is not None:
        await hass.data[DOMAIN]["store"].async_set_meal_servings(str(plan_id), msg["date"], servings)
    connection.send_result(msg["id"], {"mealplan_id": plan_id})


@websocket_api.websocket_command({
    vol.Required("type"): "skylight/mealie/servings",
    vol.Required("mealplan_id"): int,
    vol.Required("date"): str,
    vol.Required("servings"): vol.Any(None, vol.All(vol.Coerce(float), vol.Range(min=0.5, max=200))),
})
@websocket_api.async_response
@_wrap
async def ws_servings(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    """Change (or clear, with None) how many servings a planned meal is to be made for."""
    try:
        date.fromisoformat(msg["date"])
    except ValueError:
        connection.send_error(msg["id"], "invalid", "Bad date")
        return
    await hass.data[DOMAIN]["store"].async_set_meal_servings(str(msg["mealplan_id"]), msg["date"], msg["servings"])
    connection.send_result(msg["id"])


@websocket_api.websocket_command(
    {vol.Required("type"): "skylight/mealie/remove", vol.Required("mealplan_id"): int}
)
@websocket_api.async_response
@_wrap
async def ws_remove(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    try:
        resp = await _mealie_http(hass, "DELETE", f"api/households/mealplans/{msg['mealplan_id']}")
    except (aiohttp.ClientError, TimeoutError) as err:
        raise MealieError(f"Cannot reach Mealie: {err}") from err
    if resp.status >= 400:
        raise MealieError(f"Mealie refused to remove the meal (HTTP {resp.status})")
    connection.send_result(msg["id"])


@websocket_api.websocket_command({
    vol.Required("type"): "skylight/mealie/move",
    vol.Required("mealplan_id"): int,
    vol.Required("date"): str,
    vol.Required("slot"): vol.In(list(SLOT_TYPES)),
})
@websocket_api.async_response
@_wrap
async def ws_move(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    """Move a planned meal to another day and/or row (drag and drop). Keeps its entry type when the
    row allows it (a "side" stays a side within the snack row), else uses the row's first type."""
    try:
        date.fromisoformat(msg["date"])
    except ValueError:
        connection.send_error(msg["id"], "invalid", "Bad date")
        return
    path = f"api/households/mealplans/{msg['mealplan_id']}"
    current = await _mealie_json(hass, path)
    if not isinstance(current, dict):
        raise MealieError("Mealie didn't return that meal")
    types = SLOT_TYPES[msg["slot"]]
    entry_type = current.get("entryType") if current.get("entryType") in types else types[0]
    await _put_plan(hass, path, {**current, "date": msg["date"], "entryType": entry_type}, "move the meal")
    connection.send_result(msg["id"])


async def _put_plan(hass: HomeAssistant, path: str, body: dict[str, Any], what: str) -> None:
    """Write a whole meal-plan entry back (Mealie has no partial update for them)."""
    body = dict(body)
    body.pop("recipe", None)  # the API wants recipeId; the nested recipe is read-only
    entry = _entry(hass)
    session = async_get_clientsession(hass, verify_ssl=entry.data.get("verify_ssl", True))
    try:
        async with session.put(f"{entry.data['host'].rstrip('/')}/{path}", json=body, timeout=TIMEOUT,
                               headers={"Authorization": f"Bearer {entry.data['api_token']}"}) as resp:
            if resp.status >= 400:
                raise MealieError(f"Mealie refused to {what} (HTTP {resp.status})")
    except (aiohttp.ClientError, TimeoutError) as err:
        raise MealieError(f"Cannot reach Mealie: {err}") from err


@websocket_api.websocket_command({
    vol.Required("type"): "skylight/mealie/update_note",
    vol.Required("mealplan_id"): int,
    vol.Required("title"): str,
    vol.Optional("text", default=""): str,
})
@websocket_api.async_response
@_wrap
async def ws_update_note(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    """Change a note on the meal plan ("Leftovers", "Eat out") in place."""
    title = msg["title"].strip()
    if not title:
        connection.send_error(msg["id"], "invalid", "The note needs some text")
        return
    path = f"api/households/mealplans/{msg['mealplan_id']}"
    current = await _mealie_json(hass, path)
    if not isinstance(current, dict):
        raise MealieError("Mealie didn't return that meal")
    await _put_plan(hass, path, {**current, "title": title, "text": msg["text"].strip()}, "change the note")
    connection.send_result(msg["id"])


@websocket_api.websocket_command(
    {vol.Required("type"): "skylight/mealie/import", vol.Required("url"): str}
)
@websocket_api.async_response
@_wrap
async def ws_import(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    res = await _service(hass, "import_recipe", {"url": msg["url"].strip()})
    connection.send_result(msg["id"], _recipe(hass, res.get("recipe"), connection.refresh_token_id))


async def _mealie_json(hass: HomeAssistant, path: str, params: dict[str, Any] | None = None) -> Any:
    """GET a Mealie API path with the integration's own URL and token."""
    entry = _entry(hass)
    host = entry.data["host"].rstrip("/")
    session = async_get_clientsession(hass, verify_ssl=entry.data.get("verify_ssl", True))
    try:
        async with session.get(f"{host}/{path}", params=params, timeout=TIMEOUT,
                               headers={"Authorization": f"Bearer {entry.data['api_token']}"}) as resp:
            if resp.status == 404:
                raise MealieError("Not found in Mealie")
            if resp.status >= 400:
                raise MealieError(f"Mealie returned HTTP {resp.status}")
            return await resp.json(content_type=None)
    except (aiohttp.ClientError, TimeoutError) as err:
        raise MealieError(f"Cannot reach Mealie: {err}") from err


def _time(v: Any) -> str | None:
    return str(v).strip() if v not in (None, "", 0) else None


def _card(hass: HomeAssistant, r: dict[str, Any], token_id: str | None) -> dict[str, Any]:
    """A recipe from Mealie's REST list (camelCase) in the same shape as _recipe()."""
    rid = r.get("id")
    return {
        "id": rid, "name": r.get("name"), "slug": r.get("slug"), "description": r.get("description") or "",
        "total_time": _time(r.get("totalTime")), "rating": r.get("rating"), "added": r.get("createdAt") or r.get("dateAdded"),
        "categories": [c.get("name") for c in r.get("recipeCategory") or [] if c.get("name")],
        "image": _sign(hass, f"/api/skylight/mealie/image/{rid}", token_id) if rid and r.get("image") is not False else None,
    }


SORTS = {"name": ("name", "asc"), "new": ("created_at", "desc"), "rating": ("rating", "desc"), "updated": ("updated_at", "desc")}


@websocket_api.websocket_command(
    {
        vol.Required("type"): "skylight/mealie/browse",
        vol.Optional("query", default=""): str,
        vol.Optional("category"): str,
        vol.Optional("tag"): str,
        vol.Optional("sort", default="name"): vol.In(list(SORTS)),
        vol.Optional("page", default=1): vol.All(int, vol.Range(min=1)),
    }
)
@websocket_api.async_response
@_wrap
async def ws_browse(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    order, direction = SORTS[msg["sort"]]
    params: dict[str, Any] = {"page": msg["page"], "perPage": 24, "orderBy": order, "orderDirection": direction}
    if msg["query"].strip():
        params["search"] = msg["query"].strip()
    if msg.get("category"):
        params["categories"] = msg["category"]
    if msg.get("tag"):
        params["tags"] = msg["tag"]
    data = await _mealie_json(hass, "api/recipes", params)
    connection.send_result(msg["id"], {
        "items": [_card(hass, r, connection.refresh_token_id) for r in data.get("items", [])],
        "page": data.get("page", msg["page"]), "total_pages": data.get("total_pages") or data.get("totalPages") or 1,
        "total": data.get("total"),
    })


@websocket_api.websocket_command({vol.Required("type"): "skylight/mealie/organizers"})
@websocket_api.async_response
@_wrap
async def ws_organizers(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    out = {}
    for key, path in (("categories", "api/organizers/categories"), ("tags", "api/organizers/tags")):
        try:
            data = await _mealie_json(hass, path, {"perPage": -1, "orderBy": "name", "orderDirection": "asc"})
            out[key] = [{"id": x.get("id"), "name": x.get("name"), "slug": x.get("slug")} for x in data.get("items", []) if x.get("name")]
        except MealieError:
            out[key] = []
    connection.send_result(msg["id"], out)


def _unit(u: Any, plural: bool = False) -> str:
    if not u:
        return ""
    if isinstance(u, str):
        return u
    if u.get("useAbbreviation") and u.get("abbreviation"):
        return u.get("pluralAbbreviation") if plural and u.get("pluralAbbreviation") else u["abbreviation"]
    return (u.get("pluralName") if plural and u.get("pluralName") else u.get("name")) or ""


def _food(f: Any, plural: bool = False) -> str:
    if not f:
        return ""
    if isinstance(f, str):
        return f
    return (f.get("pluralName") if plural and f.get("pluralName") else f.get("name")) or ""


def _servings(r: dict[str, Any]) -> float | None:
    for key in ("recipeServings", "recipeYieldQuantity"):
        try:
            v = float(r.get(key) or 0)
        except (TypeError, ValueError):
            v = 0
        if v > 0:
            return v
    m = re.search(r"\d+(?:\.\d+)?", str(r.get("recipeYield") or ""))
    return float(m.group()) if m else None


async def _recipe_link(hass: HomeAssistant, slug: str) -> str | None:
    """Link to the recipe in Mealie's web app, for the QR code."""
    base = (hass.data[DOMAIN]["store"].data["settings"].get("mealie_phone_url") or _entry(hass).data["host"]).rstrip("/")
    cache = hass.data.setdefault(f"{DOMAIN}_mealie_group", {})
    entry_id = _entry(hass).entry_id
    if entry_id not in cache:
        try:
            cache[entry_id] = (await _mealie_json(hass, "api/groups/self")).get("slug")
        except MealieError:
            return None
    group = cache[entry_id]
    return f"{base}/g/{group}/r/{slug}" if group and slug else None


@websocket_api.websocket_command(
    {vol.Required("type"): "skylight/mealie/cook", vol.Required("recipe"): str}
)
@websocket_api.async_response
@_wrap
async def ws_cook(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    """Everything cook mode needs: structured (scalable) ingredients, steps, servings, link."""
    key = msg["recipe"].strip()
    if not re.match(r"^[\w-]{1,200}$", key):
        connection.send_error(msg["id"], "invalid", "Bad recipe id")
        return
    r = await _mealie_json(hass, f"api/recipes/{key}")
    no_amounts = bool((r.get("settings") or {}).get("disableAmount"))
    ingredients = []
    for i in r.get("recipeIngredient") or []:
        qty = i.get("quantity")
        try:
            qty = float(qty) if qty not in (None, "") else None
        except (TypeError, ValueError):
            qty = None
        text = (i.get("display") or i.get("originalText") or i.get("note") or "").strip()
        note = (i.get("note") or "").strip()
        food, unit = _food(i.get("food")), _unit(i.get("unit"))
        if qty and not food and not unit and note:  # "2 limes" typed in the editor: the text is the thing to scale
            food, note = note, ""
        unit_plural, food_plural = _unit(i.get("unit"), True), _food(i.get("food"), True) if i.get("food") else food
        scalable = not no_amounts and qty is not None and qty > 0 and bool(food or unit)
        if not scalable:
            # A recipe imported from a website keeps its amounts as plain text ("1 1/2 cups flour", amounts
            # switched off in Mealie): read the number off the front so the servings buttons scale it too.
            t_qty, rest = split_amount(text)
            if t_qty and rest:
                scalable, qty, unit, unit_plural, food, food_plural, note = True, t_qty, "", "", rest, rest, ""
        ingredients.append({
            "section": (i.get("title") or "").strip(), "text": text, "scalable": scalable, "qty": qty if scalable else None,
            "unit": unit, "unit_plural": unit_plural, "food": food, "food_plural": food_plural, "note": note,
        })
    steps = [{"section": (s.get("title") or "").strip(), "text": (s.get("text") or "").strip()}
             for s in r.get("recipeInstructions") or [] if (s.get("text") or "").strip()]
    connection.send_result(msg["id"], {
        **_card(hass, r, connection.refresh_token_id),
        "servings": _servings(r), "yield": r.get("recipeYield") or "",
        "prep_time": _time(r.get("prepTime")), "cook_time": _time(r.get("performTime") or r.get("cookTime")),
        "ingredients": [x for x in ingredients if x["text"] or x["food"]],
        "steps": steps,
        "notes": [{"title": n.get("title") or "", "text": n.get("text") or ""} for n in r.get("notes") or [] if n.get("text")],
        "source": r.get("orgURL") or "",
        "link": await _recipe_link(hass, r.get("slug") or key),
    })


@websocket_api.websocket_command(
    {vol.Required("type"): "skylight/mealie/delete_recipe", vol.Required("recipe"): str}
)
@websocket_api.async_response
@security.gated
@_wrap
async def ws_delete_recipe(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    """Permanently delete a recipe from Mealie."""
    key = msg["recipe"].strip()
    if not re.match(r"^[\w-]{1,200}$", key):
        connection.send_error(msg["id"], "invalid", "Bad recipe id")
        return
    try:
        resp = await _mealie_http(hass, "DELETE", f"api/recipes/{key}")
    except (aiohttp.ClientError, TimeoutError) as err:
        raise MealieError(f"Cannot reach Mealie: {err}") from err
    if resp.status in (401, 403):
        raise MealieError("Mealie won't let this account delete that recipe (it may be locked or owned by someone else).")
    if resp.status >= 400:
        raise MealieError(f"Mealie refused to delete the recipe (HTTP {resp.status})")
    connection.send_result(msg["id"])


def _sectioned(lines: list[str]) -> list[tuple[str, str]]:
    """(section, text) per item from editor lines: a line starting with # names the section for what follows."""
    out: list[tuple[str, str]] = []
    section = ""
    for raw in lines:
        line = str(raw).strip()
        if not line:
            continue
        if line.startswith("#"):
            section = line.lstrip("#").strip()
            continue
        out.append((section, line))
    return out


_FRACTIONS = {"½": 0.5, "⅓": 1 / 3, "⅔": 2 / 3, "¼": 0.25, "¾": 0.75, "⅛": 0.125, "⅜": 0.375, "⅝": 0.625, "⅞": 0.875}
_AMOUNT = re.compile(r"^\s*(\d+(?:[.,]\d+)?(?:\s+\d+/\d+)?|\d+/\d+|[½⅓⅔¼¾⅛⅜⅝⅞]|\d+\s*[½⅓⅔¼¾⅛⅜⅝⅞])(?:\s*(?:-|–|to)\s*\d+(?:[.,]\d+)?)?\s+(.+)$")


def split_amount(text: str) -> tuple[float | None, str]:
    """("2 limes") -> (2.0, "limes"); handles 1 1/2, 1/2, ½, 2.5 and ranges like 2-3 (the first number).
    No leading number -> (None, text), so "Salt to taste" stays plain."""
    m = _AMOUNT.match(text)
    if not m:
        return None, text.strip()
    num, rest = m.group(1).strip(), m.group(2).strip()
    total = 0.0
    for part in num.replace(",", ".").split():
        if part in _FRACTIONS:
            total += _FRACTIONS[part]
        elif part[-1] in _FRACTIONS:
            total += float(part[:-1]) + _FRACTIONS[part[-1]]
        elif "/" in part:
            a, b = part.split("/", 1)
            total += float(a) / float(b) if float(b) else 0
        else:
            total += float(part)
    return (round(total, 3) if total > 0 else None), rest


def _ingredient_rows(existing: list[dict], rows: list[tuple[str, str]]) -> list[dict]:
    """Mealie ingredient objects for the editor's lines. A line left exactly as it was keeps its structured
    amount; a changed or new line that starts with a number gets that number as its quantity and the rest
    as its text (so Mealie and cook mode both scale it); a line with no number stays plain text."""
    by_text = {}
    for i in existing:
        text = (i.get("display") or i.get("originalText") or i.get("note") or "").strip()
        by_text.setdefault(text, []).append(i)
    out = []
    prev_section = None
    for section, text in rows:
        title = section if section != prev_section else ""  # Mealie puts the section title on its first item
        prev_section = section
        kept = by_text.get(text)
        if kept:
            item = dict(kept.pop(0))
            item["title"] = title or None
            out.append(item)
        else:
            qty, rest = split_amount(text)
            out.append({"title": title or None, "note": rest if qty else text, "originalText": text,
                        "quantity": qty, "unit": None, "food": None})
    return out


@websocket_api.websocket_command(
    {
        vol.Required("type"): "skylight/mealie/save_recipe",
        vol.Required("recipe"): str,
        vol.Required("name"): str,
        vol.Optional("description", default=""): str,
        vol.Optional("yield", default=""): str,
        vol.Required("ingredients"): [str],
        vol.Required("steps"): [str],
    }
)
@websocket_api.async_response
@_wrap
async def ws_save_recipe(hass: HomeAssistant, connection, msg: dict[str, Any]) -> None:
    """Save the cook-mode editor: title, yield, description, ingredients (one per line) and steps."""
    key = msg["recipe"].strip()
    if not re.match(r"^[\w-]{1,200}$", key):
        connection.send_error(msg["id"], "invalid", "Bad recipe id")
        return
    name = msg["name"].strip()
    if not name:
        connection.send_error(msg["id"], "invalid", "The recipe needs a title")
        return
    current = await _mealie_json(hass, f"api/recipes/{key}")
    if (current.get("settings") or {}).get("locked"):
        raise MealieError("This recipe is locked in Mealie. Unlock it there first.")
    ingredients = _ingredient_rows(current.get("recipeIngredient") or [], _sectioned(msg["ingredients"]))
    prev = None
    steps = []
    for section, text in _sectioned(msg["steps"]):
        steps.append({"title": section if section != prev else "", "text": text})
        prev = section
    body = {"name": name, "description": msg["description"].strip(), "recipeYield": msg["yield"].strip(),
            "recipeIngredient": ingredients, "recipeInstructions": steps}
    settings = dict(current.get("settings") or {})
    if settings.get("disableAmount") and any(i.get("quantity") for i in ingredients):
        body["settings"] = {**settings, "disableAmount": False}  # amounts were off: turn them on so the numbers scale
    try:
        resp = await _mealie_http(hass, "PATCH", f"api/recipes/{key}", json=body)
        if resp.status in (404, 405):  # older Mealie: no partial update, send the whole recipe back
            resp = await _mealie_http(hass, "PUT", f"api/recipes/{key}", json={**current, **body})
    except (aiohttp.ClientError, TimeoutError) as err:
        raise MealieError(f"Cannot reach Mealie: {err}") from err
    if resp.status in (401, 403):
        raise MealieError("Mealie won't let this account change that recipe.")
    if resp.status >= 400:
        raise MealieError(f"Mealie refused the change (HTTP {resp.status})")
    try:
        saved = await resp.json(content_type=None)
    except Exception:  # noqa: BLE001 - some versions answer with no body
        saved = {}
    hass.data.pop(ALL_RECIPES_CACHE, None)  # the title may have changed
    connection.send_result(msg["id"], {"slug": (saved or {}).get("slug") or key, "name": (saved or {}).get("name") or name})


class MealieImageView(HomeAssistantView):
    """Recipe image from Mealie, so the tablet needn't reach Mealie directly."""

    url = "/api/skylight/mealie/image/{recipe_id}"
    name = "api:skylight:mealie:image"
    requires_auth = True

    async def get(self, request: web.Request, recipe_id: str) -> web.StreamResponse:
        hass: HomeAssistant = request.app["hass"]
        if not RECIPE_ID.match(recipe_id):
            return web.Response(status=404)
        try:
            resp = await _mealie_http(hass, "GET", f"api/media/recipes/{recipe_id}/images/min-original.webp")
            if resp.status != 200:
                return web.Response(status=404)
            body = await resp.read()
        except (MealieError, aiohttp.ClientError, TimeoutError):
            return web.Response(status=504)
        return web.Response(body=body, content_type=resp.content_type or "image/webp",
                            headers={"Cache-Control": "private, max-age=86400"})
