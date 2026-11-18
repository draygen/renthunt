"""Staying local, the real monthly cost with cats, and Massachusetts up-front fee checks."""
from datetime import datetime
from unittest import mock

from renthunt import actions, db, hunt, scoring

from . import DbTest

HOME = {"address": "100 Example St, Lowell", "label": "100 Example Street, Lowell",
        "lat": 42.6213, "lng": -71.3239}


def listing(**fields) -> dict:
    return {"title": "Two bedroom apartment", "town": "Lowell", "state": "MA", "amenities": [], "images": [],
            "description": "Nice two bedroom. Cats OK. Available now. Parking and laundry.",
            "units": [{"beds": 2.0, "price_low": 2100}], "first_seen": datetime.now().astimezone().isoformat(),
            **fields}


class LocalTest(DbTest):
    def setUp(self):
        super().setUp()
        self.settings["criteria"].update(cats=True, cat_count=2, max_price=2400, home=HOME)
        for town in self.settings["towns"]:
            town["enabled"] = True

    def score(self, item):
        return scoring.evaluate(item, self.settings)

    def test_closer_to_home_scores_higher(self):
        near = self.score(listing(lat=42.6250, lng=-71.3300))   # a few streets away
        far = self.score(listing(town="Haverhill", lat=42.7762, lng=-71.0773))
        self.assertTrue(near["is_match"] and far["is_match"])
        self.assertGreater(near["score"], far["score"])
        self.assertLess(near["home_miles"], 1)
        self.assertTrue(any("mi from home" in r for r in near["reasons"]))

    def test_town_centre_is_used_when_the_address_is_unknown(self):
        result = self.score(listing(town="Chelmsford"))
        self.assertIsNotNone(result["home_miles"])
        self.assertTrue(any(r.startswith("about") and "(Chelmsford)" in r for r in result["reasons"]))

    def test_mile_limit_rules_out_far_places(self):
        self.settings["criteria"]["max_miles"] = 6
        far = self.score(listing(town="Haverhill", lat=42.7762, lng=-71.0773))
        self.assertFalse(far["is_match"])
        self.assertTrue(any("beyond your 6 mi limit" in r for r in far["reasons"]))
        self.assertTrue(self.score(listing(lat=42.6250, lng=-71.3300))["is_match"])

    def test_without_a_home_town_order_still_decides(self):
        self.settings["criteria"]["home"] = {}
        result = self.score(listing())
        self.assertIsNone(result["home_miles"])
        self.assertTrue(result["is_match"])


class CostTest(DbTest):
    def setUp(self):
        super().setUp()
        self.settings["criteria"].update(cats=True, cat_count=2, max_price=2400)

    def test_pet_rent_per_cat_counts_both_cats(self):
        self.assertEqual(scoring.pet_rent("pet rent $35 per pet", 2), 70)
        self.assertEqual(scoring.pet_rent("$50/month pet rent", 2), 50)
        self.assertEqual(scoring.pet_rent("cats welcome with $25 monthly pet rent each", 2), 50)
        self.assertIsNone(scoring.pet_rent("cats welcome, no pet rent mentioned here", 2))

    def test_pet_rent_that_breaks_the_budget_is_flagged(self):
        item = listing(units=[{"beds": 2.0, "price_low": 2350}],
                       description="Cats OK. Pet rent: $50 per pet. Available now.")
        result = scoring.evaluate(item, self.settings)
        self.assertTrue(result["is_match"])  # the rent itself fits
        self.assertIn("over budget with pet rent: about $2,450/mo", result["flags"])
        fits = scoring.evaluate(listing(description="Cats OK. Pet rent $25 per cat."), self.settings)
        self.assertIn("+$50 pet rent ($2,150/mo all in)", fits["reasons"])

    def test_massachusetts_fee_flags(self):
        flags = scoring.fee_flags("$500 pet deposit required. application fee $50. broker fee one month.")
        self.assertEqual(len(flags), 3)
        self.assertEqual(scoring.fee_flags("no broker fee! no application fee. no pet deposit"), [])
        self.assertEqual(scoring.fee_flags("broker fee paid by landlord"), [])
        self.assertEqual(scoring.fee_flags("broker fee details: no fee listed by: john"), [])
        self.assertEqual(len(scoring.fee_flags("pets allowed with one time $250 pet fee")), 1)
        self.assertEqual(scoring.fee_flags("landlord pays the broker fee"), [])
        nh = scoring.evaluate(listing(state="NH", description="Cats OK. Pet deposit $300."), self.settings)
        self.assertFalse(any("in MA" in f for f in nh["flags"]))


class HomeSettingTest(DbTest):
    def test_set_home_stores_it_and_scores_by_distance(self):
        spot = {"lat": HOME["lat"], "lng": HOME["lng"], "label": HOME["label"]}
        settings = db.get_settings()
        settings["criteria"].update(cats=False)
        db.save_settings(settings)
        listing_id = self.add_listing(lat=42.6250, lng=-71.3300, description="Parking, laundry.")
        with mock.patch.object(actions, "geocode", return_value=spot):
            home = actions.set_home("100 Example St, Lowell")
        self.assertEqual(home["address"], "100 Example St, Lowell")
        self.assertLess(self.row(listing_id)["home_miles"], 1)
        place = actions.resolve_place("near home")
        self.assertEqual(place["label"], "Home")
        rows, _ = db.query_listings(view="all", sort="home")
        self.assertEqual(rows[0]["id"], listing_id)
        actions.set_home("")
        hunt.rescore_all()
        self.assertIsNone(self.row(listing_id)["home_miles"])
