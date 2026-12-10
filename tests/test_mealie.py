"""Mealie meal planning through HA's mealie.* services (stubbed with real response shapes)."""

from datetime import date

import pytest
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant, ServiceCall, SupportsResponse
from homeassistant.exceptions import ServiceValidationError
from homeassistant.setup import async_setup_component
from homeassistant.components.mealie import services as real
from pytest_homeassistant_custom_component.common import MockConfigEntry

MEALIE_URL = "http://mealie.local:9000"
RID = "6b0d2a3c-1111-4222-8333-944455556666"


def _recipe(name="Chicken Tacos", rid=RID):
    return {"recipe_id": rid, "user_id": "u", "group_id": "g", "name": name, "slug": "chicken-tacos",
            "description": "Weeknight tacos", "total_time": "30 min", "prep_time": None}


@pytest.fixture
async def setup(hass: HomeAssistant, tmp_path):
    hass.config.config_dir = str(tmp_path)
    (tmp_path / ".storage").mkdir()
    assert await async_setup_component(hass, "http", {})
    MockConfigEntry(domain="mealie", title="Mealie", data={"host": MEALIE_URL, "api_token": "tok"},
                    state=ConfigEntryState.LOADED).add_to_hass(hass)
    calls = []

    def handler(name, fn):
        async def run(call: ServiceCall):
            calls.append((name, dict(call.data)))
            return fn(call)
        return run

    def set_mealplan(call):
        if call.data["entry_type"] == "snack":  # emulate Mealie < 3.7
            raise ServiceValidationError("snack not supported")
        return {"mealplan": {"mealplan_id": 42, "mealplan_date": call.data["date"], "entry_type": call.data["entry_type"]}}

    schemas = {
        "get_mealplan": real.SERVICE_GET_MEALPLAN_SCHEMA, "get_recipes": real.SERVICE_GET_RECIPES_SCHEMA,
        "get_recipe": real.SERVICE_GET_RECIPE_SCHEMA, "set_mealplan": real.SERVICE_SET_MEALPLAN_SCHEMA,
        "set_random_mealplan": real.SERVICE_SET_RANDOM_MEALPLAN_SCHEMA, "import_recipe": real.SERVICE_IMPORT_RECIPE_SCHEMA,
    }
    for name, fn, resp in [
        ("get_mealplan", lambda c: {"mealplan": [
            {"mealplan_id": 7, "user_id": "u", "group_id": "g", "entry_type": "dinner",
             "mealplan_date": date(2026, 9, 26), "title": None, "description": None, "recipe": _recipe()},
            {"mealplan_id": 8, "user_id": "u", "group_id": "g", "entry_type": "side",
             "mealplan_date": date(2026, 9, 26), "title": "Fruit salad", "description": "", "recipe": None},
        ]}, SupportsResponse.ONLY),
        ("get_recipes", lambda c: {"recipes": {"items": [_recipe(), _recipe("Pancakes", RID.replace("6", "7"))]}}, SupportsResponse.ONLY),
        ("get_recipe", lambda c: {"recipe": {**_recipe(), "tags": [],
            "ingredients": [{"display": "1 lb chicken", "note": "", "original_text": None},
                            {"display": None, "note": "8 tortillas", "original_text": None}],
            "instructions": [{"text": "Cook chicken."}, {"text": "Assemble."}]}}, SupportsResponse.ONLY),
        ("set_mealplan", set_mealplan, SupportsResponse.OPTIONAL),
        ("set_random_mealplan", lambda c: None, SupportsResponse.OPTIONAL),
        ("import_recipe", lambda c: {"recipe": _recipe("Imported")}, SupportsResponse.OPTIONAL),
    ]:
        hass.services.async_register("mealie", name, handler(name, fn), schema=schemas[name], supports_response=resp)

    entry = MockConfigEntry(domain="skylight", data={})
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return calls


async def _cmd(ws, msg, _id=[500]):
    _id[0] += 1
    await ws.send_json({"id": _id[0], **msg})
    while True:
        res = await ws.receive_json()
        if res.get("id") == _id[0] and res["type"] == "result":
            return res


async def test_info_and_week(hass, setup, hass_ws_client, hass_client, aioclient_mock):
    ws = await hass_ws_client(hass)
    info = (await _cmd(ws, {"type": "skylight/mealie/info"}))["result"]
    assert info["entries"][0]["title"] == "Mealie" and info["selected"]

    res = await _cmd(ws, {"type": "skylight/mealie/week", "start": "2026-09-20", "end": "2026-09-26"})
    assert res["success"], res
    tacos, salad = res["result"]
    assert tacos == {**tacos, "id": 7, "date": "2026-09-26", "slot": "dinner"}
    assert tacos["recipe"]["name"] == "Chicken Tacos" and "authSig=" in tacos["recipe"]["image"]
    assert salad["slot"] == "snack" and salad["title"] == "Fruit salad" and salad["recipe"] is None
    assert setup[-1] == ("get_mealplan", {"config_entry_id": info["selected"], "start_date": date(2026, 9, 20), "end_date": date(2026, 9, 26)})

    # image proxied through HA with the Mealie token
    aioclient_mock.get(f"{MEALIE_URL}/api/media/recipes/{RID}/images/min-original.webp", content=b"WEBP",
                       headers={"Content-Type": "image/webp"})
    http = await hass_client()
    img = await http.get(tacos["recipe"]["image"])
    assert img.status == 200 and await img.read() == b"WEBP"
    assert aioclient_mock.mock_calls[-1][3]["Authorization"] == "Bearer tok"
    assert (await http.get("/api/skylight/mealie/image/..%2Fetc")).status in (400, 404)
    assert (await http.get("/api/skylight/mealie/image/not_a_valid_id!")).status in (400, 401, 404)


async def test_search_recipe_and_set(hass, setup, hass_ws_client, aioclient_mock):
    aioclient_mock.get(f"{MEALIE_URL}/api/recipes", status=500)  # direct API unusable: falls back to the integration's search
    ws = await hass_ws_client(hass)
    res = await _cmd(ws, {"type": "skylight/mealie/recipes", "query": "taco"})
    assert [r["name"] for r in res["result"]] == ["Chicken Tacos", "Pancakes"]
    assert setup[-1][1]["search_terms"] == "taco"

    r = (await _cmd(ws, {"type": "skylight/mealie/recipe", "recipe_id": RID}))["result"]
    assert r["ingredients"] == ["1 lb chicken", "8 tortillas"]
    assert r["instructions"] == ["Cook chicken.", "Assemble."]

    assert (await _cmd(ws, {"type": "skylight/mealie/set", "date": "2026-09-27", "slot": "dinner", "recipe_id": RID}))["success"]
    assert setup[-1] == ("set_mealplan", {**setup[-1][1], "date": date(2026, 9, 27), "entry_type": "dinner", "recipe_id": RID})

    # snack row falls back to "side" on older Mealie
    assert (await _cmd(ws, {"type": "skylight/mealie/set", "date": "2026-09-27", "slot": "snack", "note_title": "Apples"}))["success"]
    assert [c[1]["entry_type"] for c in setup[-2:]] == ["snack", "side"]

    assert (await _cmd(ws, {"type": "skylight/mealie/set", "date": "2026-09-28", "slot": "lunch", "random": True}))["success"]
    assert setup[-1][0] == "set_random_mealplan"

    assert not (await _cmd(ws, {"type": "skylight/mealie/set", "date": "2026-09-28", "slot": "lunch"}))["success"]

    imp = (await _cmd(ws, {"type": "skylight/mealie/import", "url": "https://example.com/r"}))["result"]
    assert imp["name"] == "Imported"


async def test_remove(hass, setup, hass_ws_client, aioclient_mock):
    aioclient_mock.delete(f"{MEALIE_URL}/api/households/mealplans/7", status=200)
    ws = await hass_ws_client(hass)
    assert (await _cmd(ws, {"type": "skylight/mealie/remove", "mealplan_id": 7}))["success"]
    aioclient_mock.clear_requests()
    aioclient_mock.delete(f"{MEALIE_URL}/api/households/mealplans/9", status=403)
    res = await _cmd(ws, {"type": "skylight/mealie/remove", "mealplan_id": 9})
    assert not res["success"] and "403" in res["error"]["message"]


async def test_not_connected(hass: HomeAssistant, tmp_path, hass_ws_client):
    hass.config.config_dir = str(tmp_path)
    assert await async_setup_component(hass, "http", {})
    entry = MockConfigEntry(domain="skylight", data={})
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    ws = await hass_ws_client(hass)
    assert (await _cmd(ws, {"type": "skylight/mealie/info"}))["result"] == {"entries": [], "selected": None}
    res = await _cmd(ws, {"type": "skylight/mealie/week", "start": "2026-09-20", "end": "2026-09-26"})
    assert not res["success"] and "Mealie" in res["error"]["message"]


async def test_browse_organizers_and_cook(hass, setup, hass_ws_client, aioclient_mock):
    ws = await hass_ws_client(hass)
    aioclient_mock.get(f"{MEALIE_URL}/api/recipes", json={"page": 1, "total_pages": 3, "total": 60, "items": [
        {"id": RID, "name": "Chicken Tacos", "slug": "chicken-tacos", "totalTime": "30 minutes", "rating": 5,
         "recipeCategory": [{"name": "Dinner", "slug": "dinner"}]}]})
    res = await _cmd(ws, {"type": "skylight/mealie/browse", "query": "taco", "category": "dinner", "sort": "new", "page": 1})
    assert res["success"], res
    r = res["result"]
    assert r["total_pages"] == 3 and r["items"][0]["categories"] == ["Dinner"] and "authSig=" in r["items"][0]["image"]
    q = str(aioclient_mock.mock_calls[-1][1])
    assert "search=taco" in q and "categories=dinner" in q and "orderBy=created_at" in q and "orderDirection=desc" in q
    assert aioclient_mock.mock_calls[-1][3]["Authorization"] == "Bearer tok"

    aioclient_mock.get(f"{MEALIE_URL}/api/organizers/categories", json={"items": [{"id": "c1", "name": "Dinner", "slug": "dinner"}]})
    aioclient_mock.get(f"{MEALIE_URL}/api/organizers/tags", status=500)
    org = (await _cmd(ws, {"type": "skylight/mealie/organizers"}))["result"]
    assert org == {"categories": [{"id": "c1", "name": "Dinner", "slug": "dinner"}], "tags": []}

    aioclient_mock.get(f"{MEALIE_URL}/api/groups/self", json={"slug": "home"})
    aioclient_mock.get(f"{MEALIE_URL}/api/recipes/chicken-tacos", json={
        "id": RID, "name": "Chicken Tacos", "slug": "chicken-tacos", "recipeServings": 4, "recipeYield": "4 servings",
        "prepTime": "10 minutes", "performTime": "20 minutes", "settings": {"disableAmount": False},
        "recipeIngredient": [
            {"title": "Filling", "quantity": 1.5, "unit": {"name": "pound", "pluralName": "pounds"}, "food": {"name": "chicken"},
             "note": "boneless", "display": "1 1/2 pounds chicken boneless"},
            {"quantity": 0, "unit": None, "food": None, "note": "salt to taste", "display": "salt to taste"},
        ],
        "recipeInstructions": [{"title": "", "text": "Cook chicken."}, {"text": ""}, {"title": "Serve", "text": "Assemble."}],
        "notes": [{"title": "Tip", "text": "Warm the tortillas."}], "orgURL": "https://example.com/tacos"})
    res = await _cmd(ws, {"type": "skylight/mealie/cook", "recipe": "chicken-tacos"})
    assert res["success"], res
    c = res["result"]
    assert c["servings"] == 4 and c["prep_time"] == "10 minutes" and c["cook_time"] == "20 minutes"
    chicken, salt = c["ingredients"]
    assert chicken == {"section": "Filling", "text": "1 1/2 pounds chicken boneless", "scalable": True, "qty": 1.5,
                       "unit": "pound", "unit_plural": "pounds", "food": "chicken", "food_plural": "chicken", "note": "boneless"}
    assert salt["scalable"] is False and salt["qty"] is None and salt["text"] == "salt to taste"
    assert c["steps"] == [{"section": "", "text": "Cook chicken."}, {"section": "Serve", "text": "Assemble."}]
    assert c["link"] == f"{MEALIE_URL}/g/home/r/chicken-tacos"

    bad = await _cmd(ws, {"type": "skylight/mealie/cook", "recipe": "../api/users"})
    assert not bad["success"]


async def test_save_recipe(hass, setup, hass_ws_client, aioclient_mock):
    """The cook-mode editor: an unchanged ingredient line keeps its structured amount, changed lines become
    plain text, # lines name sections, steps are rebuilt, and the title/yield/description go along."""
    ws = await hass_ws_client(hass)
    chicken = {"referenceId": "ref-1", "title": "Filling", "quantity": 1.5, "unit": {"name": "pound"}, "food": {"name": "chicken"},
               "note": "boneless", "display": "1 1/2 pounds chicken boneless"}
    aioclient_mock.get(f"{MEALIE_URL}/api/recipes/chicken-tacos", json={
        "id": RID, "name": "Chicken Tacos", "slug": "chicken-tacos", "settings": {"locked": False},
        "recipeIngredient": [chicken, {"quantity": 0, "note": "salt to taste", "display": "salt to taste"}],
        "recipeInstructions": [{"title": "", "text": "Cook chicken."}]})
    aioclient_mock.patch(f"{MEALIE_URL}/api/recipes/chicken-tacos", json={"slug": "chicken-tacos-deluxe", "name": "Chicken Tacos Deluxe"})
    res = await _cmd(ws, {"type": "skylight/mealie/save_recipe", "recipe": "chicken-tacos", "name": " Chicken Tacos Deluxe ", "yield": "6 tacos",
                          "description": "Tuesday favourite",
                          "ingredients": ["# Filling", "1 1/2 pounds chicken boneless", "2 limes", "# Toppings", "salt to taste", "", "1 1/2 cups shredded cheese", "½ tsp cumin", "2-3 jalapeños, sliced"],
                          "steps": ["Cook chicken.", "# Serve", "Assemble.", "Eat warm."]})
    assert res["success"], res
    assert res["result"] == {"slug": "chicken-tacos-deluxe", "name": "Chicken Tacos Deluxe"}
    method, url, body, _ = [c for c in aioclient_mock.mock_calls if c[0] == "PATCH"][0]
    assert body["name"] == "Chicken Tacos Deluxe" and body["recipeYield"] == "6 tacos" and body["description"] == "Tuesday favourite"
    kept, limes, salt, cheese, cumin, jal = body["recipeIngredient"]
    assert kept["quantity"] == 1.5 and kept["referenceId"] == "ref-1" and kept["title"] == "Filling"  # unchanged line: structured amount kept
    assert (limes["quantity"], limes["note"], limes["title"], limes["food"]) == (2, "limes", None, None)  # new line: number + text, so it scales
    assert salt["title"] == "Toppings" and salt["note"] == "salt to taste" and not salt["quantity"]  # unchanged line, no number: as it was
    assert (cheese["quantity"], cheese["note"]) == (1.5, "cups shredded cheese")
    assert (cumin["quantity"], cumin["note"]) == (0.5, "tsp cumin")
    assert (jal["quantity"], jal["note"]) == (2, "jalapeños, sliced")  # a range scales from its first number
    assert "settings" not in body  # amounts were already on
    assert body["recipeInstructions"] == [{"title": "", "text": "Cook chicken."}, {"title": "Serve", "text": "Assemble."}, {"title": "", "text": "Eat warm."}]

    aioclient_mock.get(f"{MEALIE_URL}/api/recipes/locked-one", json={"slug": "locked-one", "settings": {"locked": True}, "recipeIngredient": [], "recipeInstructions": []})
    res = await _cmd(ws, {"type": "skylight/mealie/save_recipe", "recipe": "locked-one", "name": "X", "ingredients": [], "steps": []})
    assert not res["success"] and "locked" in res["error"]["message"]
    res = await _cmd(ws, {"type": "skylight/mealie/save_recipe", "recipe": "chicken-tacos", "name": "  ", "ingredients": [], "steps": []})
    assert not res["success"]


def test_split_amount():
    from custom_components.skylight.mealie import split_amount
    assert split_amount("2 limes") == (2, "limes")
    assert split_amount("1 1/2 pounds chicken") == (1.5, "pounds chicken")
    assert split_amount("1/4 cup sugar") == (0.25, "cup sugar")
    assert split_amount("¾ cup milk") == (0.75, "cup milk")
    assert split_amount("1½ cups flour") == (1.5, "cups flour")
    assert split_amount("2.5 oz butter") == (2.5, "oz butter")
    assert split_amount("3 to 4 eggs") == (3, "eggs")
    assert split_amount("Salt to taste") == (None, "Salt to taste")
    assert split_amount("2") == (None, "2")  # a bare number isn't an ingredient line


async def test_save_turns_amounts_on_and_cook_scales_typed_lines(hass, setup, hass_ws_client, aioclient_mock):
    ws = await hass_ws_client(hass)
    aioclient_mock.get(f"{MEALIE_URL}/api/recipes/soup", json={
        "id": RID, "name": "Soup", "slug": "soup", "settings": {"disableAmount": True, "locked": False},
        "recipeIngredient": [], "recipeInstructions": []})
    aioclient_mock.patch(f"{MEALIE_URL}/api/recipes/soup", json={"slug": "soup", "name": "Soup"})
    res = await _cmd(ws, {"type": "skylight/mealie/save_recipe", "recipe": "soup", "name": "Soup", "ingredients": ["2 carrots", "water"], "steps": ["Boil."]})
    assert res["success"], res
    body = [c for c in aioclient_mock.mock_calls if c[0] == "PATCH"][-1][2]
    assert body["settings"]["disableAmount"] is False  # typed numbers only count once amounts are on
    # cook mode scales a quantity-plus-text ingredient as "2 carrots"
    aioclient_mock.clear_requests()
    aioclient_mock.get(f"{MEALIE_URL}/api/groups/self", json={"slug": "home"})
    aioclient_mock.get(f"{MEALIE_URL}/api/recipes/soup", json={
        "id": RID, "name": "Soup", "slug": "soup", "recipeServings": 4, "settings": {"disableAmount": False},
        "recipeIngredient": [{"quantity": 2, "unit": None, "food": None, "note": "carrots", "display": "2 carrots"},
                             {"quantity": None, "unit": None, "food": None, "note": "water", "display": "water"}],
        "recipeInstructions": [{"text": "Boil."}]})
    c = (await _cmd(ws, {"type": "skylight/mealie/cook", "recipe": "soup"}))["result"]
    carrots, water = c["ingredients"]
    assert carrots["scalable"] is True and carrots["qty"] == 2 and carrots["food"] == "carrots" and carrots["note"] == ""
    assert water["scalable"] is False and water["text"] == "water"


async def test_delete_recipe(hass, setup, hass_ws_client, aioclient_mock):
    ws = await hass_ws_client(hass)
    aioclient_mock.delete(f"{MEALIE_URL}/api/recipes/chicken-tacos", json={})
    res = await _cmd(ws, {"type": "skylight/mealie/delete_recipe", "recipe": "chicken-tacos"})
    assert res["success"], res
    assert aioclient_mock.mock_calls[-1][0] == "DELETE" and aioclient_mock.mock_calls[-1][3]["Authorization"] == "Bearer tok"
    aioclient_mock.clear_requests()
    aioclient_mock.delete(f"{MEALIE_URL}/api/recipes/locked-one", status=403)
    res = await _cmd(ws, {"type": "skylight/mealie/delete_recipe", "recipe": "locked-one"})
    assert not res["success"] and "locked" in res["error"]["message"]
    res = await _cmd(ws, {"type": "skylight/mealie/delete_recipe", "recipe": "../users/self"})
    assert not res["success"]


def test_rank_recipes():
    from custom_components.skylight.mealie import parse_query, rank_recipes
    assert parse_query('chicken "pot pie" Easy') == (["pot pie"], ["chicken", "easy"])
    rs = [{"id": str(i), "name": n, "description": d} for i, n, d in [
        (1, "Apple Pie", ""), (2, "Chicken Pot Pie", ""), (3, "Pot Roast", "a pie-like dish"),
        (4, "Chicken Soup", ""), (5, "Grilled Chicken", "great with pot pie crust"), (6, "Shepherd's Pie", "")]]
    names = lambda q, content=(): [r["name"] for r in rank_recipes(q, rs, list(content))]
    assert names("chicken pie")[:2] == ["Chicken Pot Pie", "Grilled Chicken"]  # every word in the title, then across title + description
    assert names("chicken pie")[2:] == ["Chicken Soup", "Apple Pie", "Shepherd's Pie"]  # then one word in the title (starts-with first)
    # the kitchen case: both words in the title beat a crowd of single-word matches
    cookies = [{"id": str(i), "name": n, "description": d} for i, n, d in [
        (1, "Pumpkin Pie", ""), (2, "Chocolate Chip Cookies", ""), (3, "Oatmeal Cookies", ""), (4, "Pumpkin Bread", ""),
        (5, "Pecan Pumpkin Chocolate Chip Cookies", ""), (6, "Sugar Cookies", "great with pumpkin spice latte")]]
    top = lambda q: [r["name"] for r in rank_recipes(q, cookies, [])]
    assert top("pumpkin cookies")[:2] == ["Pecan Pumpkin Chocolate Chip Cookies", "Sugar Cookies"]
    assert top("pumpkin cookie")[0] == "Pecan Pumpkin Chocolate Chip Cookies"  # singular finds the plural
    assert top("pumpkin cookies")[2:4] == ["Pumpkin Bread", "Pumpkin Pie"]  # partial matches: titles starting with the first word first, A to Z
    assert names('"pot pie"') == ["Chicken Pot Pie", "Grilled Chicken"]  # exact phrase: title, then description
    assert names("roast", content=["4"]) == ["Pot Roast", "Chicken Soup"]  # then Mealie's ingredient matches
    assert names("ipe") == []  # words match at word starts only (no "recipe" inside other words)


async def test_move(hass, setup, hass_ws_client, aioclient_mock):
    """Drag and drop: the entry is read, then written back with the new date and entry type."""
    aioclient_mock.get(f"{MEALIE_URL}/api/households/mealplans/7", json={
        "id": 7, "date": "2026-09-27", "entryType": "dinner", "title": "", "text": "", "recipeId": RID, "groupId": "g", "userId": "u",
        "recipe": {"id": RID, "name": "Chicken Tacos"}})
    aioclient_mock.put(f"{MEALIE_URL}/api/households/mealplans/7", json={})
    ws = await hass_ws_client(hass)
    assert (await _cmd(ws, {"type": "skylight/mealie/move", "mealplan_id": 7, "date": "2026-09-29", "slot": "lunch"}))["success"]
    put = [c for c in aioclient_mock.mock_calls if c[0] == "PUT"][-1]
    body = put[2]
    assert body["date"] == "2026-09-29" and body["entryType"] == "lunch" and body["recipeId"] == RID and "recipe" not in body
    # the snack row keeps a "side" as a side
    aioclient_mock.clear_requests()
    aioclient_mock.get(f"{MEALIE_URL}/api/households/mealplans/8", json={"id": 8, "date": "2026-09-27", "entryType": "side", "title": "Chips"})
    aioclient_mock.put(f"{MEALIE_URL}/api/households/mealplans/8", json={})
    assert (await _cmd(ws, {"type": "skylight/mealie/move", "mealplan_id": 8, "date": "2026-09-28", "slot": "snack"}))["success"]
    assert [c for c in aioclient_mock.mock_calls if c[0] == "PUT"][-1][2]["entryType"] == "side"
    aioclient_mock.clear_requests()
    aioclient_mock.get(f"{MEALIE_URL}/api/households/mealplans/9", json={"id": 9, "date": "2026-09-27", "entryType": "dinner"})
    aioclient_mock.put(f"{MEALIE_URL}/api/households/mealplans/9", status=403)
    res = await _cmd(ws, {"type": "skylight/mealie/move", "mealplan_id": 9, "date": "2026-09-28", "slot": "dinner"})
    assert not res["success"] and "403" in res["error"]["message"]
    assert not (await _cmd(ws, {"type": "skylight/mealie/move", "mealplan_id": 9, "date": "nope", "slot": "dinner"}))["success"]


async def test_search_ranks_titles_first(hass, setup, hass_ws_client, aioclient_mock):
    aioclient_mock.get(f"{MEALIE_URL}/api/recipes", params={"search": "taco", "perPage": 40, "page": 1}, json={"items": [{"id": "a"}]})
    aioclient_mock.get(f"{MEALIE_URL}/api/recipes", json={"items": [
        {"id": "a", "name": "Beef Stew", "slug": "beef-stew"},
        {"id": "b", "name": "Taco Soup", "slug": "taco-soup"},
        {"id": "c", "name": "Chicken Tacos", "slug": "chicken-tacos", "totalTime": "30 min"}]})
    ws = await hass_ws_client(hass)
    res = (await _cmd(ws, {"type": "skylight/mealie/recipes", "query": "taco"}))["result"]
    assert [r["name"] for r in res] == ["Taco Soup", "Chicken Tacos", "Beef Stew"]  # stew: Mealie found "taco" inside it
    assert res[1]["total_time"] == "30 min" and res[1]["id"] == "c"


async def test_cook_scales_plain_text_amounts(hass, setup, hass_ws_client, aioclient_mock):
    """A recipe imported from a website: amounts switched off in Mealie and kept as plain text. The number at
    the front of each line still scales (the servings buttons did nothing for these, 10 Dec 2026)."""
    ws = await hass_ws_client(hass)
    aioclient_mock.get(f"{MEALIE_URL}/api/groups/self", json={"slug": "home"})
    aioclient_mock.get(f"{MEALIE_URL}/api/recipes/imported", json={
        "id": RID, "name": "Imported", "slug": "imported", "recipeYield": "6 servings", "settings": {"disableAmount": True},
        "recipeIngredient": [
            {"quantity": 1, "unit": None, "food": None, "note": "1 1/2 cups flour", "display": "1 1/2 cups flour"},
            {"quantity": 0, "unit": None, "food": None, "note": "2 eggs, beaten", "display": "2 eggs, beaten"},
            {"quantity": 0, "unit": None, "food": None, "note": "Salt to taste", "display": "Salt to taste"}],
        "recipeInstructions": [{"text": "Mix."}]})
    c = (await _cmd(ws, {"type": "skylight/mealie/cook", "recipe": "imported"}))["result"]
    flour, eggs, salt = c["ingredients"]
    assert c["servings"] == 6
    assert (flour["scalable"], flour["qty"], flour["food"], flour["unit"]) == (True, 1.5, "cups flour", "")  # not Mealie's stray quantity 1
    assert (eggs["scalable"], eggs["qty"], eggs["food"], eggs["food_plural"]) == (True, 2, "eggs, beaten", "eggs, beaten")
    assert salt["scalable"] is False and salt["text"] == "Salt to taste"


async def test_new_recipe_is_searchable_at_once(hass, setup, hass_ws_client, aioclient_mock):
    """A recipe added from a phone shows up in search without waiting out the 5-minute cache."""
    import custom_components.skylight.mealie as mealie_mod
    ws = await hass_ws_client(hass)
    tacos = {"id": RID, "name": "Chicken Tacos", "slug": "chicken-tacos"}
    soup = {"id": RID.replace("6", "9"), "name": "Pumpkin Soup", "slug": "pumpkin-soup"}

    def serve(items):
        aioclient_mock.clear_requests()
        aioclient_mock.get(f"{MEALIE_URL}/api/recipes?perPage=1", json={"total": len(items), "items": items[-1:]})
        aioclient_mock.get(f"{MEALIE_URL}/api/recipes?perPage=200", json={"total": len(items), "items": items})
        aioclient_mock.get(f"{MEALIE_URL}/api/recipes", json={"total": 0, "items": []})  # Mealie's own text search

    serve([tacos])
    res = await _cmd(ws, {"type": "skylight/mealie/recipes", "query": "soup"})
    assert res["result"] == []
    serve([tacos, soup])  # the share shortcut added a recipe in Mealie
    hit = hass.data[mealie_mod.ALL_RECIPES_CACHE]
    hass.data[mealie_mod.ALL_RECIPES_CACHE] = (hit[0], hit[1], hit[2] - 11, hit[3])  # the 10-second check is due
    res = await _cmd(ws, {"type": "skylight/mealie/recipes", "query": "soup"})
    assert [r["name"] for r in res["result"]] == ["Pumpkin Soup"]
    # nothing new: the cached list is used (only the one small check goes out)
    hit = hass.data[mealie_mod.ALL_RECIPES_CACHE]
    hass.data[mealie_mod.ALL_RECIPES_CACHE] = (hit[0], hit[1], hit[2] - 11, hit[3])
    before = len(aioclient_mock.mock_calls)
    await _cmd(ws, {"type": "skylight/mealie/recipes", "query": "soup"})
    assert [str(c[1]) for c in aioclient_mock.mock_calls[before:] if "perPage=200" in str(c[1])] == []


async def test_planned_servings(hass, setup, hass_ws_client):
    ws = await hass_ws_client(hass)
    res = await _cmd(ws, {"type": "skylight/mealie/set", "date": "2026-09-26", "slot": "dinner", "recipe_id": RID, "servings": 8})
    assert res["success"] and res["result"] == {"mealplan_id": 42}
    store = hass.data["skylight"]["store"]
    assert store.data["meal_servings"]["42"] == {"date": "2026-09-26", "servings": 8}
    # the week shows it on the entry it belongs to (entry 7 here has none)
    week = (await _cmd(ws, {"type": "skylight/mealie/week", "start": "2026-09-20", "end": "2026-09-26"}))["result"]
    assert week[0]["servings"] is None
    assert (await _cmd(ws, {"type": "skylight/mealie/servings", "mealplan_id": 7, "date": "2026-09-26", "servings": 6}))["success"]
    week = (await _cmd(ws, {"type": "skylight/mealie/week", "start": "2026-09-20", "end": "2026-09-26"}))["result"]
    assert week[0]["servings"] == 6
    assert (await _cmd(ws, {"type": "skylight/mealie/servings", "mealplan_id": 7, "date": "2026-09-26", "servings": None}))["success"]
    assert "7" not in store.data["meal_servings"]
    assert not (await _cmd(ws, {"type": "skylight/mealie/servings", "mealplan_id": 7, "date": "x", "servings": 2}))["success"]
    assert not (await _cmd(ws, {"type": "skylight/mealie/set", "date": "2026-09-26", "slot": "dinner", "recipe_id": RID, "servings": 0}))["success"]
    # without servings nothing is remembered
    store.data["meal_servings"] = {}
    assert (await _cmd(ws, {"type": "skylight/mealie/set", "date": "2026-09-27", "slot": "dinner", "recipe_id": RID}))["success"]
    assert store.data["meal_servings"] == {}


async def test_update_note(hass, setup, hass_ws_client, aioclient_mock):
    ws = await hass_ws_client(hass)
    aioclient_mock.get(f"{MEALIE_URL}/api/households/mealplans/8", json={
        "id": 8, "date": "2026-09-26", "entryType": "side", "title": "Fruit salad", "text": "", "recipeId": None, "recipe": None})
    aioclient_mock.put(f"{MEALIE_URL}/api/households/mealplans/8", json={})
    res = await _cmd(ws, {"type": "skylight/mealie/update_note", "mealplan_id": 8, "title": " Fruit salad and yogurt ", "text": "berries"})
    assert res["success"], res
    body = [c for c in aioclient_mock.mock_calls if c[0] == "PUT"][-1][2]
    assert (body["title"], body["text"], body["date"], body["entryType"]) == ("Fruit salad and yogurt", "berries", "2026-09-26", "side")
    assert "recipe" not in body
    assert not (await _cmd(ws, {"type": "skylight/mealie/update_note", "mealplan_id": 8, "title": "  "}))["success"]
