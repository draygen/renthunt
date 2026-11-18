"""Operations shared by the web API and the chat assistant."""
from __future__ import annotations

import json
import statistics
import threading

import httpx

from . import ai, db, hunt
from .sources.base import miles as _miles

def resolve_place(near: str) -> dict | None:
    """Home, a saved person/place by name, otherwise a street, address or landmark."""
    settings = db.get_settings()
    home = settings["criteria"].get("home") or {}
    words = near.lower().split()
    if home.get("lat") is not None and ("home" in words or near.lower().strip() in ("my place", "where i live")):
        return {"lat": home["lat"], "lng": home["lng"], "label": "Home", "saved": True}
    for place in settings["places"]:
        if place["name"].lower() in near.lower():
            return {"lat": place["lat"], "lng": place["lng"], "label": place["name"], "saved": True}
    return geocode(near)


def search(*, near: str | None = None, radius_miles: float | None = None, sort: str = "score",
           limit: int = 300, **filters) -> dict:
    """Filtered listings. With `near`, only those within the radius, each with a `distance`."""
    near = (near or "").strip()
    if not near:
        rows, total = db.query_listings(**filters, sort=sort, limit=limit)
        return {"listings": rows, "total": total, "center": None}
    center = resolve_place(near)
    if not center:
        raise ValueError(f"could not find '{near}' on the map; add the town, e.g. 'Main St, Dracut'")
    radius = float(radius_miles or (4 if center.get("saved") else 2))
    rows, _ = db.query_listings(**{**filters, "towns": None}, sort=sort, limit=5000)
    within = []
    for row in rows:
        if row["lat"] is None or row["lng"] is None:
            continue
        row["distance"] = round(_miles(center["lat"], center["lng"], row["lat"], row["lng"]), 1)
        if row["distance"] <= radius:
            within.append(row)
    if sort in ("score", "distance"):  # nearest first unless a price or date order was asked for
        within.sort(key=lambda r: r["distance"])
    return {"listings": within[:limit], "total": len(within), "center": {**center, "radius": radius}}


CRITERIA_TYPES = {
    "min_price": int, "max_price": int, "min_beds": float, "max_beds": float, "min_baths": float,
    "cats": bool, "dogs": bool, "must_have": list, "nice_to_have": list, "exclude": list,
    "max_age_days": int, "notes": str, "cat_count": int, "move_in": str, "max_miles": float,
}


def _coerce(value, kind):
    if kind is bool:
        return value.strip().lower() in ("1", "true", "yes", "y") if isinstance(value, str) else bool(value)
    if kind is list:
        if isinstance(value, str):
            value = value.split(",")
        return [str(v).strip() for v in value if str(v).strip()]
    if kind in (int, float):
        if isinstance(value, str):
            value = value.replace("$", "").replace(",", "").strip()
        return kind(float(value))
    return str(value)


def update_criteria(patch: dict) -> dict:
    """Apply a partial criteria update, re-score everything, return the new criteria."""
    settings = db.get_settings()
    criteria = settings["criteria"]
    unknown = [k for k in patch if k not in CRITERIA_TYPES]
    if unknown:
        raise ValueError(f"unknown criteria field(s): {', '.join(unknown)}. "
                         f"Valid fields: {', '.join(CRITERIA_TYPES)}")
    for key, value in patch.items():
        if value is None:
            continue
        try:
            criteria[key] = _coerce(value, CRITERIA_TYPES[key])
        except (TypeError, ValueError):
            raise ValueError(f"{key} has an invalid value: {value!r}") from None
    if criteria["move_in"] not in ("any", "asap"):
        criteria["move_in"] = "asap" if "asap" in criteria["move_in"].lower() or "now" in criteria["move_in"].lower() else "any"
    if patch.get("cat_count"):
        criteria["cats"] = criteria["cat_count"] > 0
    if criteria["min_price"] > criteria["max_price"]:
        raise ValueError("min_price is above max_price")
    if criteria["min_beds"] > criteria["max_beds"]:
        raise ValueError("min_beds is above max_beds")
    db.save_settings(settings)
    hunt.rescore_all()
    return criteria


def lookup_zip(zip_code: str) -> dict | None:
    """Town name and coordinates for a US ZIP code (public zippopotam.us lookup)."""
    try:
        resp = httpx.get(f"https://api.zippopotam.us/us/{zip_code}", timeout=10)
        if resp.status_code != 200:
            return None
        place = resp.json()["places"][0]
        return {"name": place["place name"], "state": place["state abbreviation"],
                "lat": float(place["latitude"]), "lng": float(place["longitude"])}
    except Exception:
        return None


# Rough box around the Merrimack Valley, so "Chelmsford St" resolves here and not in another state.
GEOCODE_BOX = "-71.60,42.92,-70.90,42.42"


def geocode(place: str) -> dict | None:
    """Coordinates for a street, address or landmark (OpenStreetMap Nominatim; cached)."""
    key = "geo:" + " ".join(place.lower().split())
    cached = db.get_state(key)
    if cached:
        return cached
    try:
        resp = httpx.get(
            "https://nominatim.openstreetmap.org/search",
            params={"q": place, "format": "jsonv2", "limit": 1, "countrycodes": "us", "addressdetails": 1,
                    "viewbox": GEOCODE_BOX, "bounded": 1},
            headers={"User-Agent": "RentHunt/0.1 (personal rental search tool)"}, timeout=12,
        )
        resp.raise_for_status()
        hits = resp.json()
    except Exception:
        return None
    if not hits:
        return None
    address = hits[0].get("address") or {}
    first = hits[0]["display_name"].split(",")[0].strip()
    if address.get("house_number") and address.get("road"):
        first = f"{address['house_number']} {address['road']}"
    town = address.get("city") or address.get("town") or address.get("village") or ""
    label = f"{first}, {town}" if town and town != first else first
    found = {"lat": float(hits[0]["lat"]), "lng": float(hits[0]["lon"]), "label": label}
    db.set_state(key, found)
    return found


def add_place(name: str, where: str) -> dict:
    """Save a person or place to measure listings against, e.g. ("Mom", "Andover, MA")."""
    name, where = (name or "").strip(), (where or "").strip()
    if not name or not where:
        raise ValueError("a name and a location (town or address) are both needed")
    spot = geocode(where)
    if not spot:
        raise ValueError(f"could not find '{where}' on the map; try adding the town or state")
    settings = db.get_settings()
    places = [p for p in settings["places"] if p["name"].lower() != name.lower()]
    place = {"name": name, "label": spot["label"], "lat": spot["lat"], "lng": spot["lng"]}
    settings["places"] = [*places, place]
    db.save_settings(settings)
    return place


def set_home(where: str) -> dict:
    """Set (or with an empty string, clear) the home that listings are measured from."""
    where = (where or "").strip()
    settings = db.get_settings()
    if not where:
        settings["criteria"]["home"] = {}
    else:
        spot = geocode(where)
        if not spot:
            raise ValueError(f"could not find '{where}' on the map; include the town, e.g. '12 Main St, Lowell'")
        settings["criteria"]["home"] = {"address": where, **spot}
    db.save_settings(settings)
    hunt.rescore_all()
    return settings["criteria"]["home"]


def remove_place(name: str) -> None:
    settings = db.get_settings()
    settings["places"] = [p for p in settings["places"] if p["name"].lower() != name.strip().lower()]
    db.save_settings(settings)


def set_towns(enable: list[str] = (), disable: list[str] = (), add: list[dict] = ()) -> dict:
    settings = db.get_settings()
    towns = settings["towns"]
    by_name = {t["name"].lower(): t for t in towns}
    problems = []
    for entry in add or []:
        name = str(entry.get("name") or "").strip()
        zip_code = str(entry.get("zip") or "").strip()
        if not (zip_code.isdigit() and len(zip_code) == 5) and name.lower() not in by_name:
            problems.append(f"{name or 'new town'}: a 5-digit ZIP code is needed to add a town")
            continue
        found = (lookup_zip(zip_code) or {}) if zip_code else {}
        wanted_state = str(entry.get("state") or found.get("state") or "").upper()
        if name.lower() in by_name:
            existing = by_name[name.lower()]
            if wanted_state and existing.get("state", "MA") != wanted_state:
                # Towns are known by name; two with one name would be mixed up everywhere.
                problems.append(f"{name}: already on the list as {existing['name']}, {existing.get('state', 'MA')}; "
                                f"two towns with the same name in different states are not supported")
                continue
            existing["enabled"] = True
            continue
        town = {"name": name or found.get("name") or zip_code,
                "state": str(entry.get("state") or found.get("state") or "MA").upper(),
                "zip": zip_code, "lat": found.get("lat"), "lng": found.get("lng"), "enabled": True}
        towns.append(town)
        by_name[town["name"].lower()] = town
    for names, flag in ((enable, True), (disable, False)):
        for name in names or []:
            town = by_name.get(str(name).strip().lower())
            if town:
                town["enabled"] = flag
            else:
                problems.append(f"{name}: not in the town list (add it with its ZIP code)")
    db.save_settings(settings)
    hunt.rescore_all()
    return {"enabled": [t["name"] for t in towns if t["enabled"]],
            "available": [t["name"] for t in towns if not t["enabled"]],
            "problems": problems}


def update_schedule(patch: dict) -> dict:
    settings = db.get_settings()
    sched = settings["schedule"]
    if patch.get("enabled") is not None:
        sched["enabled"] = _coerce(patch["enabled"], bool)
    if patch.get("interval_hours") is not None:
        sched["interval_hours"] = min(168.0, max(0.5, float(patch["interval_hours"])))
    if patch.get("quick_minutes") is not None:
        minutes = float(patch["quick_minutes"])
        sched["quick_minutes"] = 0 if minutes <= 0 else min(720.0, max(10.0, minutes))
    for key in ("quiet_start", "quiet_end"):
        if patch.get(key) is not None:
            sched[key] = int(patch[key]) % 24
    db.save_settings(settings)
    return sched


def add_watch(url: str, label: str = "", render: bool = False) -> dict:
    from . import discovery
    url = (url or "").strip()
    problem = discovery.why_not(url)  # built-in sources, email-only sites, or already watched
    if problem:
        raise ValueError(problem)
    with db.connect() as conn:
        conn.execute("INSERT OR IGNORE INTO watch_urls (url, label, render) VALUES (?, ?, ?)",
                     (url, label.strip(), int(bool(render))))
        row = conn.execute("SELECT * FROM watch_urls WHERE url=?", (url,)).fetchone()
    return dict(row)


def update_watch(watch_id: int, render: bool | None = None, enabled: bool | None = None) -> None:
    """Change how a watched page is read. Switching the method forgets the remembered page,
    so the next hunt reads it afresh."""
    with db.connect() as conn:
        if render is not None:
            conn.execute("UPDATE watch_urls SET render=?, last_hash=NULL WHERE id=? AND render!=?",
                         (int(bool(render)), watch_id, int(bool(render))))
        if enabled is not None:
            conn.execute("UPDATE watch_urls SET enabled=? WHERE id=?", (int(bool(enabled)), watch_id))


def list_watches() -> list[dict]:
    with db.connect() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM watch_urls ORDER BY id")]


def start_hunt(trigger: str = "manual") -> bool:
    """Kick off a hunt in the background. False if one is already running."""
    if hunt.is_running():
        return False
    threading.Thread(target=hunt.run, args=(trigger,), daemon=True, name="hunt").start()
    return True


def market_stats() -> list[dict]:
    """Median advertised rent by town and bedroom count, over active listings."""
    listings, _ = db.query_listings(view="all", limit=5000)
    groups: dict = {}
    for listing in listings:
        if not listing["active"] or not listing["town"]:
            continue
        for unit in listing["units"]:
            if unit.get("price_low") and unit.get("beds") is not None:
                groups.setdefault((listing["town"], unit["beds"]), []).append(unit["price_low"])
    return [
        {"town": town, "beds": beds, "listings": len(prices),
         "median_rent": int(statistics.median(prices)), "lowest_rent": min(prices)}
        for (town, beds), prices in sorted(groups.items()) if len(prices) >= 2
    ]


def overview() -> dict:
    settings = db.get_settings()
    last = hunt.last_run()
    due = hunt.next_run_time(settings)
    home = settings["criteria"].get("home") or {}
    return {
        "counts": db.counts(),
        "towns": [t["name"] for t in settings["towns"] if t.get("enabled")],
        "places": ([{"name": "Home", "label": home.get("label") or home.get("address"), "lat": home["lat"],
                     "lng": home["lng"], "home": True}] if home.get("lat") is not None else []) + settings["places"],
        "max_rent": settings["criteria"].get("max_price"),
        "running": hunt.is_running(),
        "step": hunt.progress["step"],
        "last_run": last and {k: last[k] for k in ("id", "started_at", "finished_at", "status", "trigger", "summary")},
        "next_run": due.isoformat(timespec="seconds") if due else None,
        "next_quick": (lambda q: q.isoformat(timespec="seconds") if q else None)(hunt.next_quick_time(settings)),
        "ai": ai.status(settings),
    }


# ---------- how much each source actually brings ----------

SOURCE_LABELS = {"craigslist": "Craigslist", "rentcom": "Rent.com", "rentcast": "RentCast", "mail": "Email alerts"}


def source_quality() -> list[dict]:
    """Per source, and per watched page: what it lists now and how much of that is its own.

    parsed      active listings it supplied
    unique      of those, homes no other source (or other watched page) also lists
    matches     active listings that fit the criteria; unique_matches likewise
    verified / unverified   whether the last hunt could check where they came from
    problem     why its last read failed or was blocked, if it did
    last_success            when it was last read completely
    """
    settings = db.get_settings()
    with db.connect() as conn:
        rows = [dict(r) for r in conn.execute(
            "SELECT id, source, scope, dup_of, is_match, unverified FROM listings WHERE active=1")]
        watches = [dict(r) for r in conn.execute("SELECT * FROM watch_urls ORDER BY id")]
        runs = [dict(r) for r in conn.execute(
            "SELECT finished_at, summary FROM runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 200")]

    def origin(row: dict) -> str:
        return f"watch:{row['scope']}" if row["source"] == "watch" and row["scope"] else row["source"]

    groups: dict[int, set[str]] = {}
    for row in rows:
        groups.setdefault(row["dup_of"] or row["id"], set()).add(origin(row))

    stats: dict[str, dict] = {}
    for row in rows:
        entry = stats.setdefault(origin(row), {"parsed": 0, "unique": 0, "matches": 0, "unique_matches": 0,
                                               "verified": 0, "unverified": 0})
        alone = groups[row["dup_of"] or row["id"]] == {origin(row)}
        entry["parsed"] += 1
        entry["unique"] += alone
        entry["matches"] += bool(row["is_match"])
        entry["unique_matches"] += bool(row["is_match"]) and alone
        entry["unverified" if row["unverified"] else "verified"] += 1

    last_ok: dict[str, str] = {}
    last_problem: dict[str, str] = {}
    for run in runs:  # newest first
        for name, info in (json.loads(run["summary"] or "{}").get("sources") or {}).items():
            if "error" in info:
                last_problem.setdefault(name, info["error"])
            elif name != "watch":
                last_ok.setdefault(name, run["finished_at"])
                last_problem.setdefault(name, "")

    empty = {"parsed": 0, "unique": 0, "matches": 0, "unique_matches": 0, "verified": 0, "unverified": 0}
    out = []
    for name, label in SOURCE_LABELS.items():
        enabled = bool(settings["sources"].get(name, {}).get("enabled"))
        if not enabled and name not in stats:
            continue
        out.append({"key": name, "label": label, "enabled": enabled, **empty, **stats.get(name, {}),
                    "problem": last_problem.get(name) or "", "last_success": last_ok.get(name)})
    for watch in watches:
        key = f"watch:w{watch['id']}"
        bad = watch["state"] not in (None, "ok", "empty")
        out.append({"key": key, "label": watch["label"] or watch["url"], "url": watch["url"],
                    "enabled": bool(watch["enabled"]), **empty, **stats.get(key, {}),
                    "problem": watch["last_status"] if bad else "", "state": watch["state"],
                    "last_success": watch["last_success"]})
    return out
