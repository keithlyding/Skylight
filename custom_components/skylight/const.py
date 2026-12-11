"""Constants for the Skylight integration."""

DOMAIN = "skylight"  # internal id; kept so existing installs, data and entity ids carry on
DEFAULT_APP_NAME = "Lyding Strike"
APP_NAME_MAX = 40
VERSION = "1.77.0"

STORAGE_KEY = "skylight.data"
STORAGE_VERSION = 1

EVENT_UPDATED = "skylight_updated"

URL_FRONTEND = "/skylight_static"
URL_PHOTO_FILE = "/api/skylight/photo_file"
PHOTO_DIR = "skylight_photos"
PANEL_PATH = "skylight"
PANEL_ELEMENT = "skylight-panel"

def coarse_location(hass) -> tuple[float, float] | None:
    """Home location rounded to 2 decimals (about 1 km) for outside services; None if unset."""
    lat, lon = hass.config.latitude, hass.config.longitude
    if lat is None or lon is None:
        return None
    return round(float(lat), 2), round(float(lon), 2)


# Top-level keys the frontend may replace wholesale via skylight/set.
EDITABLE_KEYS = (
    "members", "chores", "meals", "todo_owners", "occasions", "lists", "settings", "family_calendars", "meal_calendars", "linked_todos", "info_calendars",
)

DEFAULT_DATA = {
    "members": [],
    "family_calendars": [],
    "chores": [],
    "meals": {},
    "lists": [
        {"id": "groceries", "name": "Groceries", "color": "#2ecc71", "items": []},
        {"id": "todo", "name": "To Do", "color": "#4a7dff", "items": []},
    ],
    "photos": [],
    # Calendars whose events fill the Meals grid (Plan to Eat feed, Mealie, ...).
    "meal_calendars": [],
    # Info-only calendars (birthdays, holidays): [{"entity": ..., "icon": ..., "color": ...}]
    "info_calendars": [],
    # HA to-do lists (e.g. Mealie shopping lists) shown in the Lists tab.
    "linked_todos": [],
    # Owner (an adult member id) for linked HA to-do lists: {entity_id: member_id}. Missing = Shared.
    "todo_owners": {},
    # Birthdays of people who aren't members, anniversaries, other yearly dates:
    # [{"id", "title", "type": "birthday"|"anniversary"|"other", "month", "day", "year"?, "members"?: [ids], "emoji"?}]
    "occasions": [],
    # Reminders set in the event editor (see reminders.py), keyed by event uid (or calendar|title|start).
    "event_meta": {},
    "notes": [],  # message board (notes.py)
    "countdowns": {},  # events shown with a countdown on Today
    # Servings a Mealie meal-plan entry is to be made for: {mealplan_id: {"date", "servings"}} (see mealie.py)
    "meal_servings": {},
    # Reminders already sent ("key|start|when" -> time sent), kept a few days so none is sent twice.
    "reminders_sent": {},
    # api_key is never sent to the browser (see SkylightStore.public).
    "immich": {"url": "", "api_key": "", "albums": [], "favorites": False},
    # Optional Google Places key for location lookup (never sent to the browser).
    "places": {"google_key": ""},
    # Optional ESV API key for the verse of the day (never sent to the browser).
    "bible": {"esv_key": ""},
    # Settings PIN: salt + PBKDF2 hash only. Never sent to the browser (see SkylightStore.public).
    "security": {"salt": "", "pin_hash": ""},
    "settings": {
        # Shown in the sidebar, the panel and the to-do list names. Families can rename it.
        "app_name": DEFAULT_APP_NAME,
        "weather_entity": None,
        "week_start": 0,
        # Kids' chore scores: the period they count over, and the marks below which they turn yellow / red.
        "score_period": "week",
        "score_yellow": 90,
        "score_red": 80,
        "garlands": "image",  # Christmas corner pieces: image (a bundled public-domain picture, or /local/... from config/www) / off / sprig (drawn)
        "garland_image": "/skylight_static/img/garland-1.png",
        "clock_24h": False,
        "screensaver_minutes": 10,
        "photo_seconds": 15,
        "family_color": "#ff9f43",
        "default_view": "7day",
        "mealie_entry": None,
        "info_on_today": True,
        "weather_alerts": True,
        "popup_timeout": 20,  # minutes before an alert or reminder pop-up nobody tapped closes by itself (0 = never)
        # Weather alert types (see ALERT_TYPES in the panel) that don't pop up or show in the banner.
        "alert_hide": [],
        # Phones (notify.mobile_app_*) that get reminders: {service: {"mode": "off"|"all"|"members", "members": [...]}}
        "reminder_phones": {},
        "default_reminder": "",  # reminder preselected for new events ("" = none; see reminders.CHOICES)
        "allow_uploads": True,
        "unlock_minutes": 5,
        # Set by the v1.29 migration; the Settings banner asks to check Adult/Kid until dismissed.
        "roles_review": False,
        # Today screen "Upcoming" card: how many occasions, and how far ahead (days).
        "upcoming_count": 3,
        "upcoming_days": 60,
        # Which kinds of chores show on the Today screen: chore | homework.
        "today_kinds": ["chore"],
        # Favorite MLB team (statsapi.mlb.com team id) for the game-day note and team page; None = off.
        "mlb_team": 109,
        # "Leave by" times from Waze (needs the Waze Travel Time integration), and how early to leave.
        "leave_by": True,
        "message_board": True,  # sticky notes on the Today screen
        "leave_buffer": 5,
        "waze_region": "us",
        # Verse of the day (verses.py): on the Today screen, on the photo screensaver, which translation,
        # and the family's own references (shown on alternate days, or only these).
        "verse_today": True,
        "verse_place": "header",  # header (under the date) | card (beside the calendar); phones always get the card
        "verse_saver": True,
        "verse_translation": "esv",
        "family_verses": [],
        "verse_only_family": False,
        # Look: theme preset, seasonal accents, dark mode and night dimming.
        "theme": "warm",            # warm | cool | slate | contrast
        "seasonal": False,
        # When "night" is (night dimming, and screens set to "Dark at night"): schedule (night_start/end) | sun.
        # Light/dark itself is chosen on each screen (saved on that device), not here.
        "night_by": "schedule",
        "night_start": "21:00",
        "night_end": "06:30",
        "night_dim": False,
        "brightness_entity": None,  # e.g. number.<tablet>_screen_brightness (Fully Kiosk)
        "day_brightness": 80,
        "night_level": 60,  # "how dark at night", 0-100: backlight down, then the picture darkened (nightmode.night_levels)
        # Also dim when nobody's around: an on/off entity (presence helper, motion or mmWave sensor);
        # "off" = empty room -> dim like night, "on" = back to normal right away.
        "idle_entity": None,
        # Turn the screen fully off later at night (a kiosk app's display entity: light.* or switch.*).
        "screen_off": False,
        "screen_off_start": "23:30",
        "screen_off_end": "06:00",
        "screen_off_entity": None,
        # Hide Home Assistant's own sidebar/header for non-admin users (e.g. the kitchen tablet).
        "hide_ha_sidebar": True,
    },
}


def app_name(data: dict | None) -> str:
    """The display name from settings (trimmed), or the default."""
    name = " ".join(str(((data or {}).get("settings") or {}).get("app_name") or "").split())[:APP_NAME_MAX]
    return name or DEFAULT_APP_NAME
