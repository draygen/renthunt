"""Finding more vacancy pages, with you deciding what gets watched.

A candidate page is tested with the same reader the hunt uses (robots.txt first, then the
page, structured data before the local model), and the result is kept for you to look at.
Nothing is read on a schedule until you approve it. "Find on a site" reads one page you
name, looks for links that lead to a vacancy list on that site (or to the listing service
it uses, such as AppFolio), and proposes those; it never follows links further than that.
"""
from __future__ import annotations

import re
from urllib.parse import urljoin, urlsplit

from bs4 import BeautifulSoup

from . import db
from .sources import ai_sources, render, robots
from .sources.base import Fetcher

# Sites that already have a source of their own, or that turn automated readers away and
# are best followed through their saved-search emails (Settings -> Sources -> Email alerts).
BUILT_IN = {"craigslist.org": "Craigslist is already a source", "rent.com": "Rent.com is already a source",
            "rentcast.io": "RentCast is already a source"}
EMAIL_ONLY = ("zillow.com", "apartments.com", "hotpads.com", "realtor.com", "trulia.com", "redfin.com",
              "zumper.com", "padmapper.com", "facebook.com", "apartmentlist.com", "forrent.com", "homes.com")
# The last part of a path that names a list of vacancies ("available-rentals", "for-rent",
# "new-hampshire-apartments-and-rentals"), as opposed to one unit's page ("118-sherwood-drive").
LIST_SEGMENT = re.compile(r"^(?!\d)[\w-]*(availab|vacanc|listings?|for-rent|rentals?|apartments?|search)[\w-]*$", re.I)
VACANCY_WORDS = re.compile(r"\b(available|availability|vacanc|for rent|rentals|apartments|listings|"
                           r"find (?:a|your) home|search units|floor ?plans)\b", re.I)
MAX_FOUND = 8


def site_key(url: str) -> str:
    """What makes two addresses the same vacancy list.

    An AppFolio company has one list whatever the path; elsewhere the host without "www."
    and the path without a trailing slash.
    """
    parts = urlsplit((url or "").strip())
    host = parts.netloc.lower().removeprefix("www.")
    if host.endswith(".appfolio.com"):
        return host
    return host + parts.path.rstrip("/").lower()


def _domain_match(host: str, domain: str) -> bool:
    return host == domain or host.endswith("." + domain)


def why_not(url: str) -> str | None:
    """Why this address should not become a watched page, or None when it may."""
    if not url.startswith(("http://", "https://")):
        return "the address must start with http:// or https://"
    host = urlsplit(url).netloc.lower().removeprefix("www.")
    for domain, reason in BUILT_IN.items():
        if _domain_match(host, domain):
            return reason
    for domain in EMAIL_ONLY:
        if _domain_match(host, domain):
            return (f"{domain} turns automated readers away; save a search there and let RentHunt "
                    "read its alert emails instead")
    key = site_key(url)
    with db.connect() as conn:
        for row in conn.execute("SELECT url, label FROM watch_urls"):
            if site_key(row["url"]) == key:
                return f"already watched as {row['label'] or row['url']}"
    return None


def candidates() -> list[dict]:
    with db.connect() as conn:
        return [dict(r) for r in conn.execute(
            "SELECT * FROM watch_candidates ORDER BY decision='pending' DESC, id DESC")]


def add(url: str, label: str = "", origin: str = "you", note: str = "", render_page: bool = False) -> dict:
    """Propose a page. Refuses one that is already watched, already proposed, or built in."""
    url = (url or "").strip()
    problem = why_not(url)
    if problem:
        raise ValueError(problem)
    key = site_key(url)
    with db.connect() as conn:
        for row in conn.execute("SELECT * FROM watch_candidates"):
            if site_key(row["url"]) == key:
                return dict(row)
        cur = conn.execute(
            "INSERT INTO watch_candidates (url, label, origin, note, render) VALUES (?, ?, ?, ?, ?)",
            (url, label.strip(), origin, note.strip(), int(bool(render_page))))
        return dict(conn.execute("SELECT * FROM watch_candidates WHERE id=?", (cur.lastrowid,)).fetchone())


def _get(candidate_id: int) -> dict:
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM watch_candidates WHERE id=?", (candidate_id,)).fetchone()
    if not row:
        raise ValueError("no such candidate page")
    return dict(row)


def test(candidate_id: int, settings: dict | None = None, fetcher: Fetcher | None = None,
         browser_page: bool | None = None) -> dict:
    """Dry-run read of a candidate, exactly as a hunt would read it. Stores only the verdict."""
    candidate = _get(candidate_id)
    settings = settings or db.get_settings()
    use_browser = candidate["render"] if browser_page is None else browser_page
    own_fetcher = fetcher is None
    fetcher = fetcher or Fetcher(settings.get("request_delay_seconds", 2.5), lambda _: None)
    browser = render.Browser(settings["sources"]["watch"].get("render_timeout_seconds", 30)) if use_browser else None
    try:
        page = ai_sources.read_page({"id": 0, "url": candidate["url"], "label": candidate["label"],
                                     "render": bool(use_browser)}, settings, fetcher, browser)
    finally:
        if own_fetcher:
            fetcher.close()
        if browser:
            browser.close()
    with db.connect() as conn:
        conn.execute(
            "UPDATE watch_candidates SET state=?, status=?, method=?, in_towns=?, elsewhere=?, tested_at=?, "
            "render=? WHERE id=?",
            (page.state, page.status, page.method, len(page.items), page.elsewhere, db.now(),
             int(bool(use_browser)), candidate_id))
    return {**_get(candidate_id), "items": page.items}


def approve(candidate_id: int) -> dict:
    """Start watching a candidate on every hunt."""
    from . import actions
    candidate = _get(candidate_id)
    watch = actions.add_watch(candidate["url"], candidate["label"], bool(candidate["render"]))
    with db.connect() as conn:
        conn.execute("UPDATE watch_candidates SET decision='approved' WHERE id=?", (candidate_id,))
    return watch


def dismiss(candidate_id: int) -> None:
    _get(candidate_id)
    with db.connect() as conn:
        conn.execute("UPDATE watch_candidates SET decision='dismissed' WHERE id=?", (candidate_id,))


def find_on_site(url: str, settings: dict | None = None, fetcher: Fetcher | None = None) -> list[dict]:
    """Read one page you name and propose the links on it that look like a vacancy list."""
    url = (url or "").strip()
    if not url.startswith(("http://", "https://")):
        raise ValueError("the address must start with http:// or https://")
    settings = settings or db.get_settings()
    own_fetcher = fetcher is None
    fetcher = fetcher or Fetcher(settings.get("request_delay_seconds", 2.5), lambda _: None)
    try:
        refused = robots.check(url, fetcher)
        if refused:
            raise ValueError(refused)
        resp = fetcher.get(url)
    finally:
        if own_fetcher:
            fetcher.close()
    if resp.status_code >= 400:
        raise ValueError(f"the site answered HTTP {resp.status_code}")
    base = str(resp.url)
    home = urlsplit(base).netloc.lower().removeprefix("www.")
    soup = BeautifulSoup(resp.text, "html.parser")
    picked: dict[str, str] = {}
    for link in soup.find_all("a", href=True):
        href = urljoin(base, link["href"]).split("#")[0]
        parts = urlsplit(href)
        host = parts.netloc.lower().removeprefix("www.")
        text = " ".join(link.get_text(" ").split())[:80]
        segments = [s for s in parts.path.split("/") if s]
        on_platform = host.endswith(".appfolio.com") and parts.path.rstrip("/") in ("/listings", "/listings/listings")
        list_page = bool(segments) and bool(LIST_SEGMENT.match(segments[-1]))
        same_site = host == home and (list_page or (len(segments) == 1 and bool(VACANCY_WORDS.search(text))))
        if parts.scheme in ("http", "https") and (on_platform or same_site) and href.rstrip("/") != base.rstrip("/"):
            picked.setdefault(site_key(href), href)
    found = []
    for href in list(picked.values())[:MAX_FOUND * 3]:
        if why_not(href):
            continue
        found.append(add(href, origin=f"found on {home}"))
        if len(found) >= MAX_FOUND:
            break
    return found
