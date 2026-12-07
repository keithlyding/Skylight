"""Unit tests for chore rules (run: python3 -m pytest tests)."""

import importlib.util
import pathlib
from datetime import date, timedelta


_spec = importlib.util.spec_from_file_location(
    "chores", pathlib.Path(__file__).parents[1] / "custom_components/skylight/chores.py"
)
chores = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(chores)

MON = date(2026, 9, 21)
TUE = date(2026, 9, 22)
NEXT_MON = date(2026, 9, 28)


def test_daily_toggle_reports_done_state():
    c = {"repeat": "daily", "completions": []}
    assert chores.toggle(c, MON) is True
    assert chores.is_done(c, MON) and not chores.is_done(c, TUE)
    assert chores.toggle(c, MON) is False
    assert not chores.is_done(c, MON)


def test_weekly_done_for_whole_iso_week():
    c = {"repeat": "weekly", "stars": 1, "completions": []}
    chores.toggle(c, MON)
    assert chores.is_done(c, TUE)
    assert not chores.is_done(c, NEXT_MON)
    # untoggling on another day of the same week clears it
    assert chores.toggle(c, TUE) is False
    assert c["completions"] == []


def test_specific_days_due():
    c = {"repeat": "days", "days": [0, 2], "completions": []}
    assert chores.is_due(c, MON)
    assert not chores.is_due(c, TUE)


def test_once_disappears_after_completion_day():
    c = {"repeat": "once", "stars": 3, "completions": []}
    assert chores.is_due(c, MON)
    chores.toggle(c, MON)
    assert chores.is_due(c, MON)
    assert not chores.is_due(c, TUE)


def test_completion_history_is_capped():
    c = {"repeat": "daily", "stars": 1, "completions": []}
    for i in range(450):
        chores.toggle(c, date.fromordinal(MON.toordinal() + i))
    assert len(c["completions"]) == 400
    assert c["completions"][-1] == date.fromordinal(MON.toordinal() + 449).isoformat()  # newest kept


FRI = date(2026, 10, 2)  # a recycling Friday


def test_every_other_week_on_friday():
    c = {"repeat": "days", "days": [4], "every_weeks": 2, "start": FRI.isoformat(), "completions": []}
    assert chores.is_due(c, FRI)
    assert not chores.is_due(c, date(2026, 10, 9))       # off week
    assert chores.is_due(c, date(2026, 10, 16))          # two weeks later
    assert not chores.is_due(c, date(2026, 10, 15))      # right week, wrong day
    assert not chores.is_due(c, date(2026, 9, 25))       # before the start week


def test_start_date_mid_week_counts_that_week():
    # Start on Monday of the recycling week; Friday of that week is due.
    c = {"repeat": "days", "days": [4], "every_weeks": 2, "start": "2026-09-28", "completions": []}
    assert chores.is_due(c, FRI) and not chores.is_due(c, date(2026, 10, 9))


def test_weekly_days_without_interval_unchanged():
    c = {"repeat": "days", "days": [0, 2], "completions": []}
    assert chores.is_due(c, MON) and not chores.is_due(c, TUE)


def test_monthly_dates():
    c = {"repeat": "monthly", "month_days": [1, 15], "completions": []}
    assert chores.is_due(c, date(2026, 10, 1)) and chores.is_due(c, date(2026, 10, 15))
    assert not chores.is_due(c, date(2026, 10, 2))
    last = {"repeat": "monthly", "month_days": [31], "completions": []}
    assert chores.is_due(last, date(2026, 2, 28)) and chores.is_due(last, date(2026, 4, 30))
    assert not chores.is_due(last, date(2026, 4, 29))
    lastday = {"repeat": "monthly", "month_days": [-1], "completions": []}
    assert chores.is_due(lastday, date(2028, 2, 29)) and not chores.is_due(lastday, date(2028, 2, 28))


def test_every_three_months_from_start():
    c = {"repeat": "monthly", "month_days": [1], "every_months": 3, "start": "2026-10-01", "completions": []}
    due = [m for m in range(1, 13) if chores.is_due(c, date(2027, m, 1))]
    assert due == [1, 4, 7, 10]
    assert not chores.is_due(c, date(2026, 7, 1))  # never before the start


def test_every_52_weeks():
    c = {"repeat": "days", "days": [5], "every_weeks": 52, "start": "2026-10-03", "completions": []}
    assert chores.is_due(c, date(2026, 10, 3))
    assert not chores.is_due(c, date(2026, 10, 10))
    assert chores.is_due(c, date(2027, 10, 2))


def test_keep_showing_until_done():
    c = {"repeat": "monthly", "month_days": [1], "carry": True, "completions": []}
    assert chores.is_due(c, date(2026, 10, 1))
    assert chores.is_due(c, date(2026, 10, 5))  # missed: still showing
    assert chores.overdue_since(c, date(2026, 10, 5)) == date(2026, 10, 1)
    assert chores.overdue_since(c, date(2026, 10, 1)) is None
    assert chores.toggle(c, date(2026, 10, 5)) is True
    assert chores.is_due(c, date(2026, 10, 5)) and chores.is_done(c, date(2026, 10, 5))  # shows checked today
    assert not chores.is_due(c, date(2026, 10, 6))  # gone afterwards
    assert chores.is_due(c, date(2026, 11, 1)) and not chores.is_done(c, date(2026, 11, 1))
    assert chores.toggle(c, date(2026, 10, 5)) is False  # uncheck brings it back
    assert chores.is_due(c, date(2026, 10, 6))
    # Without carry, a missed date simply disappears.
    plain = {"repeat": "monthly", "month_days": [1], "completions": []}
    assert not chores.is_due(plain, date(2026, 10, 5))


def test_day_states_match_the_rules():
    """day_states (what screens draw) agrees with is_due / is_done / overdue_since for every day."""
    from datetime import timedelta
    cases = [
        {"repeat": "daily", "completions": ["2026-10-02"]},
        {"repeat": "weekly", "completions": ["2026-10-07"]},
        {"repeat": "once", "completions": []},
        {"repeat": "once", "completions": ["2026-10-09"]},
        {"repeat": "days", "days": [0, 3], "every_weeks": 2, "start": "2026-09-28", "completions": ["2026-10-12"]},
        {"repeat": "monthly", "month_days": [1, 15], "completions": ["2026-10-15"]},
        {"repeat": "monthly", "month_days": [-1], "every_months": 3, "start": "2026-10-01", "carry": True,
         "completions": ["2026-11-03", "2027-02-01"]},
        {"repeat": "days", "days": [5], "every_weeks": 13, "start": "2026-09-05", "carry": True,
         "completions": ["2026-09-08", "2027-03-01"]},
        {"repeat": "monthly", "month_days": [1], "carry": True, "completions": ["2026-10-03", "2027-01-01"]},
    ]
    start, end = date(2026, 9, 1), date(2027, 6, 30)
    for c in cases:
        got = chores.day_states(c, start, end)
        want = {}
        d = start
        while d <= end:
            if chores.is_due(c, d):
                since = chores.overdue_since(c, d)
                want[d.isoformat()] = [chores.is_done(c, d), since.isoformat() if since else None]
            d += timedelta(days=1)
        assert got == want, c


def test_stats_counts():
    today = date(2026, 10, 14)
    daily = {"repeat": "daily", "created": "2026-10-05", "completions": ["2026-10-05", "2026-10-06", "2026-10-08"]}
    assert chores.stats(daily, date(2026, 10, 4), date(2026, 10, 10), today) == (6, 3)  # starts at creation
    assert chores.stats(daily, date(2026, 10, 12), date(2026, 10, 20), today) == (3, 0)  # never past today
    weekly = {"repeat": "weekly", "created": "2026-09-01", "completions": ["2026-10-07"]}
    assert chores.stats(weekly, date(2026, 10, 5), date(2026, 10, 18), today, week_start=1) == (2, 1)
    filt = {"repeat": "monthly", "month_days": [1], "carry": True, "created": "2026-09-01",
            "completions": ["2026-09-03"]}
    assert chores.stats(filt, date(2026, 9, 1), date(2026, 10, 14), today) == (2, 1)  # Sep done late, Oct missed


async def test_chore_view_command(hass, tmp_path, hass_storage, hass_ws_client):
    from homeassistant.setup import async_setup_component
    from pytest_homeassistant_custom_component.common import MockConfigEntry
    from homeassistant.util import dt as dt_util
    hass.config.config_dir = str(tmp_path)
    today = dt_util.now().date()
    hass_storage["skylight.data"] = {"version": 1, "key": "skylight.data", "data": {
        "members": [{"id": "k", "name": "Kid", "role": "kid", "color": "#123456", "avatar": "x", "calendars": []}],
        "chores": [{"id": "c1", "member_id": "k", "title": "Bed", "repeat": "daily", "created": today.isoformat(),
                    "completions": [today.isoformat()]}]}}
    assert await async_setup_component(hass, "http", {})
    e = MockConfigEntry(domain="skylight", data={})
    e.add_to_hass(hass)
    assert await hass.config_entries.async_setup(e.entry_id)
    ws = await hass_ws_client(hass)
    t = today.isoformat()
    await ws.send_json({"id": 1, "type": "skylight/chores/view", "start": t, "end": t, "ranges": [[t, t]]})
    r = await ws.receive_json()
    assert r["success"], r
    assert r["result"]["days"] == {"c1": {t: [True, None]}}
    assert r["result"]["stats"] == [{"k": [1, 1]}]
    await ws.send_json({"id": 2, "type": "skylight/chores/view", "start": "2020-01-01", "end": "2026-01-01"})
    assert not (await ws.receive_json())["success"]  # range too long


async def test_chore_view_kinds(hass, tmp_path, hass_storage, hass_ws_client):
    """Homework and grown-ups' tasks share the engine; the totals can be limited to one kind."""
    from homeassistant.setup import async_setup_component
    from pytest_homeassistant_custom_component.common import MockConfigEntry
    from homeassistant.util import dt as dt_util
    from custom_components.skylight import chores as ch
    from custom_components.skylight.store import clean_chores
    hass.config.config_dir = str(tmp_path)
    t = dt_util.now().date().isoformat()
    hass_storage["skylight.data"] = {"version": 1, "key": "skylight.data", "data": {
        "members": [{"id": "k", "name": "Kid", "role": "kid", "color": "#123456", "avatar": "x", "calendars": []}],
        "chores": [{"id": "c1", "member_id": "k", "title": "Bed", "repeat": "daily", "created": t, "completions": [t]},
                   {"id": "h1", "member_id": "k", "title": "Math", "kind": "homework", "repeat": "daily", "created": t, "completions": []},
                   {"id": "h2", "member_id": "k", "title": "Reading", "kind": "homework", "repeat": "once", "start": t, "created": t, "completions": []}]}}
    assert await async_setup_component(hass, "http", {})
    e = MockConfigEntry(domain="skylight", data={})
    e.add_to_hass(hass)
    assert await hass.config_entries.async_setup(e.entry_id)
    ws = await hass_ws_client(hass)
    await ws.send_json({"id": 1, "type": "skylight/chores/view", "start": t, "end": t, "ranges": [[t, t]], "kinds": ["chore"]})
    r = (await ws.receive_json())["result"]
    assert set(r["days"]) == {"c1", "h1", "h2"}  # every kind has its days
    assert r["stats"] == [{"k": [1, 1]}]  # only the chore counted
    await ws.send_json({"id": 2, "type": "skylight/chores/view", "start": t, "end": t, "ranges": [[t, t]], "kinds": ["homework"]})
    assert (await ws.receive_json())["result"]["stats"] == [{"k": [2, 0]}]
    await ws.send_json({"id": 3, "type": "skylight/chores/view", "start": t, "end": t, "ranges": [[t, t]]})
    assert (await ws.receive_json())["result"]["stats"] == [{"k": [3, 1]}]
    await ws.send_json({"id": 4, "type": "skylight/chores/view", "start": t, "end": t, "kinds": ["task"]})
    assert not (await ws.receive_json())["success"]
    assert ch.kind_of({}) == "chore" and ch.kind_of({"kind": "homework"}) == "homework" and ch.kind_of({"kind": "task"}) == "chore"
    assert clean_chores([{"id": "1", "kind": "task"}, {"id": "2", "kind": "homework"}]) == [{"id": "1"}, {"id": "2", "kind": "homework"}]
    assert ch.clean_repeat({"repeat": "weekly", "every_weeks": "x"}) == {"repeat": "weekly", "days": [], "month_days": [], "every_weeks": 1, "every_months": 1, "carry": False}
    assert ch.clean_repeat({"repeat": "never"}) is None and ch.clean_repeat("daily") is None


def test_weekly_follows_week_start_setting():
    """A "once a week" chore done on Wednesday Oct 7 covers that week, Sunday- or Monday-based."""
    c = {"repeat": "weekly", "completions": ["2026-10-07"]}
    sun, mon = 0, 1
    assert chores.is_done(c, date(2026, 10, 4), sun) and chores.is_done(c, date(2026, 10, 10), sun)  # Sun Oct 4 - Sat Oct 10
    assert not chores.is_done(c, date(2026, 10, 11), sun)  # next Sunday starts a new week
    assert chores.is_done(c, date(2026, 10, 11), mon)  # Monday weeks: Sunday Oct 11 is still that week
    assert not chores.is_done(c, date(2026, 10, 4), mon)
    today = date(2026, 10, 14)
    c2 = {"repeat": "weekly", "created": "2026-09-01", "completions": ["2026-10-07"]}
    assert chores.stats(c2, date(2026, 10, 4), date(2026, 10, 17), today, week_start=sun) == (2, 1)
    # Unchecking on Saturday removes Wednesday's check-off (same week)
    assert chores.toggle(c, date(2026, 10, 10), week_start=sun) is False and c["completions"] == []


def test_done_log_records_when_and_who():
    c = {"repeat": "monthly", "month_days": [1], "carry": True, "completions": ["2026-08-01"]}
    assert chores.toggle(c, date(2026, 10, 3), at="2026-10-03T18:32:05-05:00", by="Alex") is True
    assert c["done_log"] == {"2026-10-03": {"at": "2026-10-03T18:32:05-05:00", "by": "Alex"}}
    assert chores.toggle(c, date(2026, 10, 3), at="2026-10-03T18:40:00-05:00") is False  # unchecked: entry gone
    assert c["done_log"] == {} and c["completions"] == ["2026-08-01"]
    assert chores.toggle(c, date(2026, 10, 4), at="2026-10-04T09:00:00-05:00") is True
    assert c["done_log"] == {"2026-10-04": {"at": "2026-10-04T09:00:00-05:00"}}
    old = {"repeat": "daily", "completions": ["2026-10-01"]}
    assert chores.toggle(old, date(2026, 10, 2)) is True and "done_log" not in old  # no time given: no log


async def test_toggle_records_time_and_user(hass, tmp_path, hass_storage, hass_ws_client):
    from homeassistant.setup import async_setup_component
    from pytest_homeassistant_custom_component.common import MockConfigEntry
    hass.config.config_dir = str(tmp_path)
    hass_storage["skylight.data"] = {"version": 1, "key": "skylight.data", "data": {
        "members": [{"id": "h", "name": "House", "role": "home", "color": "#777777", "avatar": "x", "calendars": []}],
        "chores": [{"id": "f", "member_id": "h", "title": "Furnace filter", "repeat": "monthly", "month_days": [1],
                    "carry": True, "completions": []}]}}
    assert await async_setup_component(hass, "http", {})
    e = MockConfigEntry(domain="skylight", data={})
    e.add_to_hass(hass)
    assert await hass.config_entries.async_setup(e.entry_id)
    ws = await hass_ws_client(hass)
    await ws.send_json({"id": 1, "type": "skylight/chore/toggle", "chore_id": "f", "date": "2026-10-03"})
    assert (await ws.receive_json())["success"]
    entry = hass.data["skylight"]["store"].data["chores"][0]["done_log"]["2026-10-03"]
    assert entry["at"].startswith("20") and "T" in entry["at"]
    assert entry.get("by")  # the logged-in test user's name


# ----- rotation: a chore that passes between kids -----

def test_rotation_member_on():
    c = {"member_id": "z", "repeat": "daily", "rotate": {"every": "week", "members": ["z", "c", "r"], "start": "2026-10-04", "offset": 0}}
    week = {"2026-10-03": "r", "2026-10-04": "z", "2026-10-10": "z", "2026-10-11": "c", "2026-10-18": "r", "2026-10-25": "z"}
    for d, who in week.items():
        assert chores.member_on(c, date.fromisoformat(d)) == who, d  # Sunday weeks; before the start it counts back
    c["rotate"]["offset"] = 1
    assert chores.member_on(c, date(2026, 10, 4)) == "c"
    assert chores.member_on({"member_id": "z"}, date(2026, 10, 4)) == "z"  # not rotating
    m = {"rotate": {"every": "month", "members": ["a", "b"], "start": "2026-01-15", "offset": 0}}
    assert [chores.member_on(m, date(2026, mo, 1)) for mo in (1, 2, 3, 12)] == ["a", "b", "a", "b"]
    f = {"rotate": {"every": "2weeks", "members": ["a", "b"], "start": "2026-10-07", "offset": 0}}
    assert [chores.member_on(f, date(2026, 10, d)) for d in (4, 10, 11, 17, 18, 24, 25)] == ["a", "a", "a", "a", "b", "b", "b"]
    assert chores.member_on(f, date(2026, 11, 1)) == "a"
    dd = {"rotate": {"every": "day", "members": ["a", "b", "c"], "start": "2026-10-01", "offset": 0}}
    assert [chores.member_on(dd, date(2026, 10, d)) for d in (1, 2, 3, 4)] == ["a", "b", "c", "a"]
    # Monday weeks move the boundary (offset is 1 here: Oct 5-11 is the second week, Oct 12-18 the third)
    assert chores.member_on(c, date(2026, 10, 11), week_start=1) == "r" and chores.member_on(c, date(2026, 10, 12), week_start=1) == "z"


def test_rotation_periods():
    assert chores.period_start(date(2026, 10, 17), "week") == date(2026, 10, 11)
    assert chores.period_start(date(2026, 10, 17), "week", week_start=1) == date(2026, 10, 12)
    assert chores.period_start(date(2026, 10, 17), "month") == date(2026, 10, 1)
    assert chores.period_start(date(2026, 10, 17), "day") == date(2026, 10, 17)
    # two-week score periods are the same on every screen: counted from the week of Jan 7 2024
    assert chores.period_start(date(2026, 10, 17), "2weeks") == chores.period_start(date(2026, 10, 24), "2weeks") == date(2026, 10, 11)
    assert chores.period_start(date(2026, 10, 25), "2weeks") == date(2026, 10, 25)
    assert chores.period_shift(date(2026, 10, 11), "2weeks", 1) == date(2026, 10, 25)
    assert chores.period_shift(date(2026, 12, 1), "month", 1) == date(2027, 1, 1) and chores.period_shift(date(2026, 1, 1), "month", -1) == date(2025, 12, 1)
    assert chores.period_index(date(2026, 10, 24), "week", anchor=date(2026, 10, 4)) == 2
    assert chores.period_index(date(2026, 10, 3), "week", anchor=date(2026, 10, 4)) == -1


def test_clean_rotate():
    ok = chores.clean_rotate({"every": "week", "members": ["a", "b", "a"], "start": "2026-10-04", "offset": 5})
    assert ok == {"every": "week", "members": ["a", "b"], "start": "2026-10-04", "offset": 1}
    assert chores.clean_rotate({"every": "week", "members": ["a"], "start": "2026-10-04"}) is None  # one kid is no rotation
    assert chores.clean_rotate({"every": "fortnight", "members": ["a", "b"], "start": "2026-10-04"}) is None
    assert chores.clean_rotate({"every": "week", "members": ["a", "b"], "start": "soon"}) is None
    assert chores.clean_rotate("week") is None


def test_rotation_stats_go_to_whoever_had_it():
    today = date(2026, 10, 24)
    c = {"member_id": "z", "repeat": "daily", "created": "2026-10-01", "completions": ["2026-10-12", "2026-10-13", "2026-10-19"],
         "rotate": {"every": "week", "members": ["z", "c", "r"], "start": "2026-10-04", "offset": 0}}
    # Oct 11-17 was c's week (2 of 7 done), Oct 18-24 r's (1 of 7)
    assert chores.member_stats(c, date(2026, 10, 11), date(2026, 10, 24), today) == {"c": [7, 2], "r": [7, 1]}
    assert chores.member_stats(c, date(2026, 10, 14), date(2026, 10, 20), today) == {"c": [4, 0], "r": [3, 1]}  # part weeks
    plain = {"member_id": "z", "repeat": "daily", "created": "2026-10-01", "completions": ["2026-10-12"]}
    assert chores.member_stats(plain, date(2026, 10, 11), date(2026, 10, 17), today) == {"z": [7, 1]}
    # a once-a-week chore rotating daily counts per week, for the week's first holder
    wk = {"repeat": "weekly", "created": "2026-10-01", "completions": ["2026-10-13"],
          "rotate": {"every": "day", "members": ["a", "b"], "start": "2026-10-11", "offset": 0}}
    assert chores.member_stats(wk, date(2026, 10, 11), date(2026, 10, 17), today) == {"a": [1, 1]}


def test_give():
    c = {"member_id": "z", "repeat": "daily", "rotate": {"every": "week", "members": ["z", "c", "r"], "start": "2026-10-04", "offset": 0}}
    assert chores.member_on(c, date(2026, 10, 17)) == "c"
    chores.give(c, "z", date(2026, 10, 17))  # Sam takes this week; the rotation carries on from there
    assert c["rotate"]["offset"] == 2
    assert [chores.member_on(c, date(2026, 10, d)) for d in (17, 24, 31)] == ["z", "c", "r"]
    import pytest
    with pytest.raises(ValueError):
        chores.give(c, "x", date(2026, 10, 17))
    plain = {"member_id": "z", "repeat": "daily"}
    chores.give(plain, "c", date(2026, 10, 17))
    assert plain["member_id"] == "c"


async def test_chore_view_and_give_with_rotation(hass, tmp_path, hass_storage, hass_ws_client):
    from homeassistant.setup import async_setup_component
    from pytest_homeassistant_custom_component.common import MockConfigEntry
    from homeassistant.util import dt as dt_util
    hass.config.config_dir = str(tmp_path)
    today = dt_util.now().date()
    start = (today - timedelta(days=(today.weekday() + 1) % 7 + 7)).isoformat()  # the Sunday a week before this week's (Sunday weeks; works on a Sunday too)
    hass_storage["skylight.data"] = {"version": 1, "key": "skylight.data", "data": {
        "members": [{"id": "a", "name": "A", "role": "kid", "color": "#123456", "avatar": "x", "calendars": []},
                    {"id": "b", "name": "B", "role": "kid", "color": "#123456", "avatar": "y", "calendars": []}],
        "chores": [{"id": "c1", "member_id": "a", "title": "Dishes", "repeat": "daily", "created": start, "completions": [today.isoformat()],
                    "rotate": {"every": "week", "members": ["a", "b"], "start": start, "offset": 0}}]}}
    assert await async_setup_component(hass, "http", {})
    e = MockConfigEntry(domain="skylight", data={})
    e.add_to_hass(hass)
    assert await hass.config_entries.async_setup(e.entry_id)
    store = hass.data["skylight"]["store"]
    ws = await hass_ws_client(hass)
    t = today.isoformat()
    await ws.send_json({"id": 1, "type": "skylight/chores/view", "start": t, "end": t, "ranges": [[t, t]]})
    r = (await ws.receive_json())["result"]
    assert r["days"] == {"c1": {t: [True, None, "b"]}}  # the second week: B's turn
    assert r["stats"] == [{"b": [1, 1]}]
    await ws.send_json({"id": 2, "type": "skylight/chore/give", "chore_id": "c1", "member_id": "a"})
    assert (await ws.receive_json())["success"]
    assert store.data["chores"][0]["rotate"]["offset"] == 1
    await ws.send_json({"id": 3, "type": "skylight/chores/view", "start": t, "end": t, "ranges": [[t, t]]})
    assert (await ws.receive_json())["result"]["days"]["c1"][t][2] == "a"
    await ws.send_json({"id": 4, "type": "skylight/chore/give", "chore_id": "c1", "member_id": "zz"})
    assert not (await ws.receive_json())["success"]


def test_rotation_math_matches_the_panel():
    """helpers.js works out whose turn it is for the All view; it must agree with chores.py."""
    import json
    import subprocess
    import shutil
    import pytest
    from panel_js import HELPERS
    if not shutil.which("node"):
        pytest.skip("node not installed")
    cases = []
    for every, start in (("week", "2026-10-07"), ("2weeks", "2026-10-07"), ("month", "2026-01-15"), ("day", "2026-10-01")):
        for ws in (0, 1):
            for off in (0, 2):
                cases.append({"every": every, "start": start, "ws": ws, "offset": off})
    script = HELPERS + f"""
    const cases = {json.dumps(cases)}; const out = [];
    for (const k of cases) {{
      const c = {{ member_id: "a", rotate: {{ every: k.every, members: ["a", "b", "c"], start: k.start, offset: k.offset }} }};
      for (let d = parseYmd("2025-11-20"); d <= parseYmd("2027-03-05"); d = addDays(d, 1)) out.push(choreHolder(c, d, k.ws));
    }}
    console.log(JSON.stringify(out));"""
    got = json.loads(subprocess.run(["node", "-e", script], capture_output=True, text=True, check=True).stdout)
    want = []
    for k in cases:
        c = {"member_id": "a", "rotate": {"every": k["every"], "members": ["a", "b", "c"], "start": k["start"], "offset": k["offset"]}}
        d = date(2025, 11, 20)
        while d <= date(2027, 3, 5):
            want.append(chores.member_on(c, d, week_start=k["ws"]))
            d += timedelta(days=1)
    assert got == want
