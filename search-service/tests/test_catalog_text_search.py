"""Regression tests for free-text catalog search (pure criteria building, no MongoDB).

The text index covers only business_name and short_description. City and sphere words typed by
a user must still find listings, so the query is built as an OR of three conditions.
"""

import re
import unittest

from app.services.search_service import BUSINESS_TYPE_LABELS, _business_types_matching, _text_query_criteria


class TextQueryCriteriaTests(unittest.TestCase):
    def test_empty_or_blank_query_adds_no_condition(self) -> None:
        self.assertEqual(_text_query_criteria(""), {})
        self.assertEqual(_text_query_criteria("   "), {})

    def test_query_searches_name_description_city_and_sphere(self) -> None:
        conditions = _text_query_criteria("кафе")["$or"]
        self.assertIn({"business_name": {"$regex": "кафе", "$options": "i"}}, conditions)
        self.assertIn({"short_description": {"$regex": "кафе", "$options": "i"}}, conditions)
        self.assertIn({"location.city": {"$regex": "кафе", "$options": "i"}}, conditions)
        self.assertIn({"business_type": {"$in": ["food"]}}, conditions)

    def test_no_text_operator_inside_or(self) -> None:
        # MongoDB rejects $text nested in $or ("No query solutions"): it must never appear there.
        conditions = _text_query_criteria("Екатеринбург")["$or"]
        self.assertFalse(any("$text" in condition for condition in conditions))

    def test_city_only_query_has_no_sphere_condition(self) -> None:
        conditions = _text_query_criteria("Екатеринбург")["$or"]
        self.assertEqual(len(conditions), 3)
        self.assertEqual(conditions[2], {"location.city": {"$regex": "Екатеринбург", "$options": "i"}})

    def test_regex_metacharacters_are_escaped(self) -> None:
        conditions = _text_query_criteria("Кафе (центр)")["$or"]
        regex = conditions[0]["business_name"]["$regex"]
        self.assertEqual(regex, re.escape("Кафе (центр)"))
        self.assertTrue(re.search(regex, "Кафе (центр)"))

    def test_sphere_label_words_map_to_codes_case_insensitively(self) -> None:
        self.assertEqual(_business_types_matching("АЙТИ"), ["itd"])
        self.assertEqual(_business_types_matching("салон"), ["services", "beauty"])
        self.assertEqual(_business_types_matching("Вендинг"), ["vending"])

    def test_unknown_words_do_not_add_a_sphere_condition(self) -> None:
        self.assertEqual(_business_types_matching("qwerty"), [])
        criteria = _text_query_criteria("qwerty")
        # name, description and city only: no sphere condition for an unknown word.
        self.assertEqual(len(criteria["$or"]), 3)
        self.assertFalse(any("business_type" in condition for condition in criteria["$or"]))

    def test_every_sphere_code_has_a_visible_label(self) -> None:
        self.assertEqual(len(BUSINESS_TYPE_LABELS), 13)
        self.assertTrue(all(label.strip() for label in BUSINESS_TYPE_LABELS.values()))


if __name__ == "__main__":
    unittest.main()
