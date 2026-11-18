"""Shared plumbing for listing sources.

Every source returns a list of plain dicts ("items") with these keys (all but the
first four optional): source, source_id, url, title, town, state, address, lat, lng,
units [{beds, price_low, price_high, sqft}], baths, sqft, description, images,
amenities, contact, posted_at, available, scope.

`scope` names the one search or page that produced the item ("town:Lowell", "w3").
A source's fetch() returns a SourceResult saying which scopes were read completely and
which could not be, so the hunt only counts a listing as missing when the search that
would have shown it really ran.
"""
from __future__ import annotations

import math
import re
import time
from dataclasses import dataclass, field
from typing import Callable
from urllib.parse import urlsplit

import httpx

from .. import config

Log = Callable[[str], None]


@dataclass
class SourceResult:
    """What one source found, and how much of it could actually be checked."""
    items: list[dict] = field(default_factory=list)
    # Scopes read completely: a listing missing from one of these is really gone from it.
    checked: set[str] = field(default_factory=set)
    # Scopes confirmed identical to their last good read: their listings still stand.
    unchanged: set[str] = field(default_factory=set)
    # Scopes that could not be read, or only partly: {scope: reason}. Their listings are
    # kept and shown as unverified.
    failed: dict[str, str] = field(default_factory=dict)
    # Scopes deliberately not attempted this time (not due, out of budget): {scope: reason}.
    skipped: dict[str, str] = field(default_factory=dict)
    labels: dict[str, str] = field(default_factory=dict)  # scope -> name for messages
    note: str = ""  # one line about the source as a whole, shown with the run

    def problems(self) -> list[str]:
        return [f"{self.labels.get(scope, scope)}: {reason}" for scope, reason in self.failed.items()]


class Fetcher:
    """HTTP client that spaces requests out so we stay a light, polite visitor."""

    def __init__(self, delay: float, log: Log, transport: httpx.BaseTransport | None = None,
                 min_delay: float = 0.5):
        self.delay = max(min_delay, float(delay))
        self.log = log
        self._last = 0.0
        # Per-site spacing a site asked for in its robots.txt (Crawl-delay), on top of `delay`.
        self.host_delay: dict[str, float] = {}
        self._host_last: dict[str, float] = {}
        self.client = httpx.Client(
            headers={"User-Agent": config.USER_AGENT, "Accept-Language": "en-US,en;q=0.9"},
            follow_redirects=True, timeout=30, transport=transport,
        )

    def get(self, url: str, params: dict | None = None) -> httpx.Response:
        host = urlsplit(url).netloc.lower()
        now = time.monotonic()
        wait = max(self.delay - (now - self._last),
                   self.host_delay.get(host, 0) - (now - self._host_last.get(host, -1e9)))
        if wait > 0:
            time.sleep(wait)
        try:
            return self.client.get(url, params=params)
        finally:
            self._last = self._host_last[host] = time.monotonic()

    def close(self) -> None:
        self.client.close()


def miles(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = (math.sin((p2 - p1) / 2) ** 2
         + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lng2 - lng1) / 2) ** 2)
    return 3958.8 * 2 * math.asin(math.sqrt(a))


STATE_NAMES = {"MA": ("massachusetts", "mass."), "NH": ("new hampshire", "n.h.")}
ZIP_STATES = (("01", "MA"), ("02", "MA"), ("03", "NH"))
OTHER_STATES = ("RI", "CT", "VT", "ME", "NY", "CO", "CA", "FL", "TX", "NJ", "PA")


def stated_state(text: str | None) -> str | None:
    """The US state a piece of address text names ("Hudson, NH 03051" -> "NH"), or None.

    Read from a two-letter code next to a comma or ZIP, the state's name, or the ZIP code
    itself, so "Hudson, MA" is never taken for Hudson, New Hampshire.
    """
    text = text or ""
    code = re.search(r"(?:,\s*|\s)([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?|\s*,?\s*(?:USA?|United States)?\s*$)", text)
    if code and (code.group(1) in STATE_NAMES or code.group(1) in OTHER_STATES):
        return code.group(1)
    low = text.lower()
    for state, names in STATE_NAMES.items():
        if any(re.search(rf"\b{re.escape(n)}(?!\w)", low) for n in names):
            return state
    zip_code = re.search(r"\b(\d{5})(?:-\d{4})?\b\s*(?:,?\s*(?:USA?|United States))?\s*$", text.strip())
    if zip_code:
        return next((state for prefix, state in ZIP_STATES if zip_code.group(1).startswith(prefix)), None)
    return None


def assign_town(towns: list[dict], locality: str | None, lat=None, lng=None, state: str | None = None) -> dict | None:
    """Map a free-text locality (or coordinates) onto one of the configured towns.

    When the text (or `state`) names a state, only towns in that state can match: a
    listing in Hudson, MA is not one in Hudson, NH.
    """
    loc = (locality or "").lower()
    state = (state or stated_state(locality) or "").upper() or None
    if loc:
        # Longest name first so "North Andover" is not swallowed by "Andover".
        for town in sorted(towns, key=lambda t: -len(t["name"])):
            if state and town.get("state", "MA") != state:
                continue
            if re.search(rf"\b{re.escape(town['name'].lower())}\b", loc):
                return town
    if lat is not None and lng is not None:
        located = [t for t in towns if t.get("lat") is not None and t.get("lng") is not None]
        if located:
            nearest = min(located, key=lambda t: miles(lat, lng, t["lat"], t["lng"]))
            if miles(lat, lng, nearest["lat"], nearest["lng"]) <= 2.5:
                return nearest
    return None


def enabled_towns(settings: dict) -> list[dict]:
    return [t for t in settings["towns"] if t.get("enabled")]


def parse_price(text: str | None) -> int | None:
    match = re.search(r"\$?\s*(\d[\d,]{2,})", text or "")
    return int(match.group(1).replace(",", "")) if match else None
