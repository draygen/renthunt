"""Source expansion: southern NH towns, robots.txt, the review queue, and source quality."""
from unittest import mock

import httpx

from renthunt import actions, db, discovery, hunt
from renthunt.sources import ai_sources, craigslist, robots
from renthunt.sources.base import Fetcher, assign_town, stated_state

from . import FIXTURES, DbTest

PM = "https://examplepm.appfolio.com/listings"
NH_PAGE = (FIXTURES / "appfolio_nh.html").read_text()


def fetcher_for(routes: dict, default=(404, "")) -> Fetcher:
    """A fetcher answering from {url-or-path-suffix: (status, body)}; records every URL asked for."""
    asked = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        asked.append(url)
        for key, (status, body) in routes.items():
            if url.split("?")[0].endswith(key) or url.startswith(key):
                return httpx.Response(status, text=body)
        return httpx.Response(default[0], text=default[1])

    fetcher = Fetcher(0, lambda _: None, transport=httpx.MockTransport(handler), min_delay=0)
    fetcher.asked = asked
    return fetcher


def with_nh(settings: dict) -> dict:
    for town in settings["towns"]:
        if town["name"] in ("Hudson", "Nashua", "Pelham", "Lowell"):
            town["enabled"] = True
    db.save_settings(settings)
    return settings


class StateTest(DbTest):
    def test_state_is_read_from_codes_names_and_zips(self):
        self.assertEqual(stated_state("12 Ferry St, Hudson, NH 03051"), "NH")
        self.assertEqual(stated_state("7 Washington St, Hudson, MA 01749"), "MA")
        self.assertEqual(stated_state("Nashua, New Hampshire"), "NH")
        self.assertEqual(stated_state("Pelham 03076"), "NH")
        self.assertEqual(stated_state("Denver, CO 80202"), "CO")
        self.assertIsNone(stated_state("Hudson"))

    def test_hudson_ma_is_not_hudson_nh(self):
        towns = self.settings["towns"]
        self.assertEqual(assign_town(towns, "Hudson, NH 03051")["state"], "NH")
        self.assertIsNone(assign_town(towns, "Hudson, MA 01749"))
        self.assertIsNone(assign_town(towns, "Hudson", state="MA"))
        self.assertEqual(assign_town(towns, "Hudson")["state"], "NH")  # no state given: the only Hudson we know
        self.assertEqual(assign_town(towns, "Lowell, MA")["name"], "Lowell")
        self.assertIsNone(assign_town(towns, "Lowell, NH"))

    def test_appfolio_page_keeps_nh_towns_and_drops_the_other_hudson(self):
        settings = with_nh(self.settings)
        page = ai_sources.read_page({"id": 9, "url": PM, "label": "", "render": False}, settings,
                                    fetcher_for({"/listings": (200, NH_PAGE)}))
        self.assertEqual(page.state, "ok")
        found = {(i["town"], i["state"]) for i in page.items}
        self.assertEqual(found, {("Hudson", "NH"), ("Nashua", "NH"), ("Lowell", "MA")})
        self.assertEqual(page.elsewhere, 1)  # Hudson, MA
        self.assertIn("1 more outside your towns", page.status)

    def test_nh_towns_are_searched_on_the_nh_craigslist_site(self):
        settings = with_nh(self.settings)
        for town in settings["towns"]:
            town["enabled"] = town["name"] in ("Lowell", "Nashua")
        fetcher = fetcher_for({}, default=(200, "<html></html>"))
        result = craigslist.fetch(settings, fetcher, lambda _: None)
        self.assertEqual(result.checked, {"town:Lowell", "town:Nashua"})
        self.assertTrue(any(u.startswith("https://boston.craigslist.org/") and "postal=01852" in u for u in fetcher.asked))
        self.assertTrue(any(u.startswith("https://nh.craigslist.org/") and "postal=03060" in u for u in fetcher.asked))

    def test_craigslist_studio_is_not_counted_as_a_one_bedroom(self):
        def page(title: str, beds: int) -> str:
            meta = {"itemListElement": [{"item": {"name": title, "numberOfBedrooms": beds,
                                                  "address": {"addressLocality": "Nashua", "addressRegion": "NH"}}}]}
            return (f'<script type="application/ld+json">{__import__("json").dumps(meta)}</script>'
                    f'<li class="cl-static-search-result"><a href="https://nh.craigslist.org/apa/d/x/7.html">'
                    f'<div class="title">{title}</div><div class="price">$1,600</div></a></li>')
        beds = lambda title, n: craigslist.parse_search(page(title, n))[0]["units"][0]["beds"]
        self.assertEqual(beds("Spacious studio for rent!!!", 1), 0)
        self.assertEqual(beds("Studio 9 Lofts: 2 bedroom with parking", 2), 2)
        self.assertEqual(beds("Art studio space plus 1 bedroom", 1), 1)
        self.assertEqual(beds("Nashua 1 bedroom", 1), 1)

    def test_a_town_cannot_be_added_twice_in_two_states(self):
        out = actions.set_towns(add=[{"name": "Hudson", "zip": "01749", "state": "MA"}])
        self.assertTrue(out["problems"] and "same name" in out["problems"][0])
        self.assertEqual([t["state"] for t in db.get_settings()["towns"] if t["name"] == "Hudson"], ["NH"])


class RobotsTest(DbTest):
    def test_disallowed_page_is_blocked_not_read(self):
        fetcher = fetcher_for({"/robots.txt": (200, "User-agent: *\nDisallow: /listings\n"),
                               "/listings": (200, NH_PAGE)})
        page = ai_sources.read_page({"id": 1, "url": PM, "label": "", "render": False}, with_nh(self.settings), fetcher)
        self.assertEqual(page.state, "blocked")
        self.assertIn("robots.txt", page.status)
        self.assertEqual(fetcher.asked, ["https://examplepm.appfolio.com/robots.txt"])  # the page itself never loaded

    def test_appfolio_style_rules_allow_the_listing_page_and_set_the_crawl_delay(self):
        rules = "User-agent: *\nCrawl-delay: 10\nAllow: /listings$\nAllow: /listings/listings\nDisallow: /\n"
        fetcher = fetcher_for({"/robots.txt": (200, rules), "/listings": (200, NH_PAGE)})
        self.assertIsNone(robots.check(PM, fetcher))
        self.assertEqual(fetcher.host_delay["examplepm.appfolio.com"], 10)
        self.assertIsNotNone(robots.check("https://examplepm.appfolio.com/listings/detail/x", fetcher))
        robots.check(PM, fetcher)
        self.assertEqual(fetcher.asked.count("https://examplepm.appfolio.com/robots.txt"), 1)  # cached

    def test_rfc9309_matching_unlike_the_standard_library(self):
        # AppFolio's real layout: blank lines inside the group, which urllib.robotparser reads as
        # "no rules", allowing everything.
        rules, delay = robots.parse("User-agent: *\nCrawl-delay: 10\n\nAllow: /listings$\n"
                                    "Allow: /listings/listings\n\nDisallow: /\n".splitlines())
        self.assertEqual(delay, 10)
        verdicts = {path: robots.allowed(rules, path) for path in
                    ("/listings", "/listings/", "/listings/listings", "/listings/detail/1", "/admin", "/robots.txt")}
        self.assertEqual(verdicts, {"/listings": True, "/listings/": False, "/listings/listings": True,
                                    "/listings/detail/1": False, "/admin": False, "/robots.txt": True})
        rules, _ = robots.parse(["User-agent: *", "Disallow: /*.pdf$", "Disallow: /private", "Allow: /private/ok"])
        self.assertFalse(robots.allowed(rules, "/a.pdf"))
        self.assertTrue(robots.allowed(rules, "/private/ok/1"))  # the longer rule wins
        rules, _ = robots.parse(["User-agent: Googlebot", "Disallow: /", "User-agent: *", "Disallow: /tmp"])
        self.assertTrue(robots.allowed(rules, "/listings"))  # a rule for another bot is not ours

    def test_missing_or_broken_robots_does_not_stop_the_read(self):
        self.assertIsNone(robots.check(PM, fetcher_for({"/robots.txt": (404, "")})))
        self.assertIsNone(robots.check("https://other.example/x", fetcher_for({"/robots.txt": (503, "")})))

    def test_robots_refusal_in_a_hunt_keeps_listings_unverified(self):
        settings = with_nh(self.settings)
        settings["sources"]["craigslist"]["enabled"] = settings["sources"]["rentcom"]["enabled"] = False
        db.save_settings(settings)
        with db.connect() as conn:
            conn.execute("INSERT INTO watch_urls (url, label) VALUES (?, 'PM')", (PM,))
        ok = fetcher_for({"/robots.txt": (404, ""), "/listings": (200, NH_PAGE)})
        with mock.patch.object(hunt, "Fetcher", lambda *a, **k: ok):
            hunt.run("test")
        db.set_state("robots:https://examplepm.appfolio.com", None)  # the site changes its rules
        refused = fetcher_for({"/robots.txt": (200, "User-agent: *\nDisallow: /\n"), "/listings": (200, NH_PAGE)})
        for _ in range(4):
            with db.connect() as conn:
                conn.execute("UPDATE listings SET last_seen='2026-01-01T00:00:00+00:00'")
            with mock.patch.object(hunt, "Fetcher", lambda *a, **k: refused):
                run = hunt.run("test")
        self.assertEqual(run["status"], "failed")
        with db.connect() as conn:
            rows = [dict(r) for r in conn.execute("SELECT active, unverified FROM listings WHERE source='watch'")]
        self.assertEqual(len(rows), 3)
        self.assertTrue(all(r["active"] and r["unverified"] for r in rows))


class QueueTest(DbTest):
    def test_duplicates_built_ins_and_email_only_sites_are_refused(self):
        actions.add_watch("https://examplepm.appfolio.com/listings/listings", "Example PM")
        for url, words in [(PM, "already watched"), ("https://examplepm.appfolio.com/listings/", "already watched"),
                           ("https://boston.craigslist.org/search/apa", "already a source"),
                           ("https://www.zillow.com/lowell-ma/rentals/", "alert emails"),
                           ("https://www.redfin.com/city/9695/MA/Lowell/apartments-for-rent", "alert emails")]:
            with self.assertRaises(ValueError) as caught:
                discovery.add(url)
            self.assertIn(words, str(caught.exception))
        with self.assertRaises(ValueError):
            actions.add_watch(PM)  # the assistant cannot double-watch it either
        first = discovery.add("https://www.snh.example/available-rentals/", "SNH")
        again = discovery.add("https://snh.example/available-rentals", "SNH again")
        self.assertEqual(first["id"], again["id"])

    def test_test_then_approve(self):
        settings = with_nh(self.settings)
        candidate = discovery.add(PM, "Example PM")
        tested = discovery.test(candidate["id"], settings, fetcher_for({"/listings": (200, NH_PAGE)}))
        self.assertEqual((tested["state"], tested["in_towns"], tested["elsewhere"]), ("ok", 3, 1))
        self.assertEqual(tested["method"], "AppFolio listing page")
        self.assertEqual(actions.list_watches(), [])  # testing never starts a watch
        self.assertFalse(db.query_listings(view="all")[1])  # nor stores listings
        watch = discovery.approve(candidate["id"])
        self.assertEqual(watch["url"], PM)
        self.assertEqual(discovery.candidates()[0]["decision"], "approved")

    def test_find_on_site_proposes_vacancy_links_only(self):
        fetcher = fetcher_for({"/robots.txt": (404, ""), "https://www.example-pm.test/": (200, (FIXTURES / "pm_home.html").read_text())})
        found = discovery.find_on_site("https://www.example-pm.test/", self.settings, fetcher)
        urls = sorted(f["url"] for f in found)
        self.assertEqual(urls, ["https://examplepm.appfolio.com/listings", "https://www.example-pm.test/available-rentals/",
                                "https://www.example-pm.test/new-hampshire-apartments-and-rentals/"])  # no single-unit pages
        self.assertTrue(all(f["origin"] == "found on example-pm.test" for f in found))
        self.assertEqual(len(fetcher.asked), 2)  # robots.txt and the one page; no links followed


class QualityTest(DbTest):
    def test_unique_counts_follow_duplicate_groups(self):
        with_nh(self.settings)
        with db.connect() as conn:
            conn.execute("INSERT INTO watch_urls (id, url, label) VALUES (3, ?, 'PM')", (PM,))
        address = "144 Stevens Street, Apt 6, Lowell, MA 01851"
        self.add_listing(source="watch", scope="w3", title="144 Stevens Street, Apt 6", address=address, price=2100)
        self.add_listing(source="craigslist", title="Stevens St 2BR", address=address, price=2100)  # the same home
        self.add_listing(source="watch", scope="w3", title="144 Stevens Street, Apt 2",
                         address="144 Stevens Street, Apt 2, Lowell, MA 01851", price=2100)  # another unit
        self.add_listing(source="craigslist", title="Somewhere else", address="9 Other Rd, Lowell, MA 01852", price=1900)
        hunt.rescore_all()
        with db.connect() as conn:
            grouped = conn.execute("SELECT COUNT(*) FROM listings WHERE dup_of IS NOT NULL").fetchone()[0]
        self.assertEqual(grouped, 1)  # same unit merged; apartment 2 stays its own home
        quality = {q["key"]: q for q in actions.source_quality()}
        self.assertEqual((quality["watch:w3"]["parsed"], quality["watch:w3"]["unique"]), (2, 1))
        self.assertEqual((quality["craigslist"]["parsed"], quality["craigslist"]["unique"]), (2, 1))
        self.assertEqual(quality["watch:w3"]["label"], "PM")
