import unittest

from acceptance import COUNTS, group_for, percentile, validate


class AcceptanceValidationTests(unittest.TestCase):
    def cases(self):
        hosts = {"youtube": "youtube.com", "instagram": "instagram.com", "facebook": "facebook.com",
                 "other": "example.org", "direct": "media.example.org"}
        return [{"url": f"https://{hosts[group]}/{i}" + (".mp4" if group == "direct" else ""),
                 "group": group, "authorized": True, "no_protected_music": True}
                for group, count in COUNTS.items() for i in range(count)]

    def test_complete_matrix_and_percentiles(self):
        validate(self.cases())
        self.assertEqual(percentile([1, 2, 3, 4], .95), 4)
        self.assertEqual(group_for("https://youtube.com.example.org/x"), "other")

    def test_rejects_incomplete_duplicate_or_unauthorized_cases(self):
        cases = self.cases()
        with self.assertRaises(ValueError):
            validate(cases[:-1])
        with self.assertRaises(ValueError):
            validate(cases + [cases[0]])
        cases[0]["no_protected_music"] = False
        with self.assertRaises(ValueError):
            validate(cases)
