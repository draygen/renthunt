"""robots.txt: whether a site lets automated readers load a page, and how often.

RentHunt reads a handful of vacancy pages a few times a day, but it is still a program,
so it asks first. A site's rules are fetched once a day and cached. Following RFC 9309:
no robots.txt (any 4xx) means everything is allowed; a robots.txt that cannot be read
(5xx, timeout) is not taken as a refusal here, because the page request that follows
fails the same way and is reported as not checked, never as empty.

Python's urllib.robotparser is not used: it ends a group at a blank line and does not know
the `*` and `$` wildcards, so it reads AppFolio's file as allowing everything. This follows
RFC 9309 instead: groups run until the next user-agent line, the longest matching rule
wins, and an allow wins a tie.
"""
from __future__ import annotations

import re
import time
from urllib.parse import unquote, urlsplit

from .. import config, db
from .base import Fetcher

CACHE_SECONDS = 24 * 3600
MAX_CRAWL_DELAY = 30.0  # honour a site's Crawl-delay up to this many seconds


def _rules(host_url: str, fetcher: Fetcher) -> tuple[str, list[str]]:
    """(how the rules were obtained, robots.txt lines), cached for a day."""
    key = "robots:" + host_url
    cached = db.get_state(key)
    if cached and time.time() - cached.get("at", 0) < CACHE_SECONDS:
        return cached["kind"], cached["lines"]
    try:
        resp = fetcher.get(host_url + "/robots.txt")
        if resp.status_code >= 500:
            kind, lines = "unreachable", []
        elif resp.status_code >= 400 or "<html" in resp.text[:500].lower():
            kind, lines = "none", []
        else:
            kind, lines = "rules", resp.text.splitlines()[:2000]
    except Exception:
        kind, lines = "unreachable", []
    if kind != "unreachable":  # try again next time rather than remember an outage
        db.set_state(key, {"at": time.time(), "kind": kind, "lines": lines})
    return kind, lines


def check(url: str, fetcher: Fetcher) -> str | None:
    """None when `url` may be read; otherwise why not. Also applies the site's Crawl-delay."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return "not a web address"
    kind, lines = _rules(f"{parts.scheme}://{parts.netloc}", fetcher)
    if kind != "rules":
        return None
    rules, delay = parse(lines)
    if delay:
        fetcher.host_delay[parts.netloc.lower()] = min(delay, MAX_CRAWL_DELAY)
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    if not allowed(rules, path):
        return "the site's robots.txt asks automated readers not to load this page"
    return None


def parse(lines: list[str], agent: str = config.USER_AGENT) -> tuple[list[tuple[bool, str]], float | None]:
    """The (allow, pattern) rules and Crawl-delay that apply to `agent`.

    A group naming a token in our user agent wins over the `*` group; several groups for
    the same agent are merged.
    """
    groups: list[tuple[list[str], list[tuple[bool, str]], list[float]]] = []
    agents: list[str] | None = None
    for raw in lines:
        line = raw.split("#", 1)[0].strip()
        if ":" not in line:
            continue
        field, value = (part.strip() for part in line.split(":", 1))
        field = field.lower()
        if field == "user-agent":
            if agents is None or groups[-1][1] or groups[-1][2]:  # a new group starts
                agents = []
                groups.append((agents, [], []))
            agents.append(value.lower())
        elif agents is not None and field in ("allow", "disallow"):
            if value:  # an empty Disallow allows everything: no rule
                groups[-1][1].append((field == "allow", value))
        elif agents is not None and field == "crawl-delay":
            try:
                groups[-1][2].append(float(value))
            except ValueError:
                pass
    product = agent.lower()
    named = [g for g in groups if any(a != "*" and a and a in product for a in g[0])]
    chosen = named or [g for g in groups if "*" in g[0]]
    rules = [rule for g in chosen for rule in g[1]]
    delays = [d for g in chosen for d in g[2]]
    return rules, (max(delays) if delays else None)


def _pattern(rule: str) -> re.Pattern:
    anchored = rule.endswith("$")
    body = re.escape(unquote(rule[:-1] if anchored else rule)).replace(r"\*", ".*")
    return re.compile(body + ("$" if anchored else ""))


def allowed(rules: list[tuple[bool, str]], path: str) -> bool:
    """RFC 9309 matching: the longest matching rule decides; allow wins a tie."""
    if path == "/robots.txt":
        return True
    path = unquote(path)
    best: tuple[int, bool] | None = None
    for allow, rule in rules:
        if _pattern(rule).match(path):
            weight = (len(rule), allow)
            if best is None or weight > best:
                best = weight
    return True if best is None else best[1]
