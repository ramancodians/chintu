"""Verify that every registered language supplies the complete Android interface."""
import re
import unittest
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path


MOBILE = Path(__file__).resolve().parent
RES = MOBILE / "src/main/res"
REGISTRY = (MOBILE.parent / "shared/locales.ts").read_text(encoding="utf-8")
TAGS = re.findall(r"^\s*([a-z]+):\s*\{\s*locale:", REGISTRY, re.MULTILINE)
PLACEHOLDER = re.compile(r"%(?:\d+\$)?[a-zA-Z%]")


def strings(directory):
    result = {}
    for path in sorted(directory.glob("*.xml")):
        for entry in ET.parse(path).getroot().findall("string"):
            key = entry.attrib["name"]
            if key in result:
                raise ValueError(f"Duplicate {key} in {path}")
            result[key] = "".join(entry.itertext()).strip()
    return result


class AndroidLocales(unittest.TestCase):
    def test_registered_languages(self):
        default = strings(RES / "values")
        self.assertIn("en", TAGS)
        self.assertEqual(
            {p.parent.name for p in RES.glob("values*/strings.xml")},
            {"values" if tag == "en" else f"values-{tag}" for tag in TAGS},
        )
        for tag in TAGS:
            if tag == "en":
                continue
            with self.subTest(language=tag):
                translated = strings(RES / f"values-{tag}")
                self.assertEqual(translated.keys(), default.keys())
                for key, value in translated.items():
                    self.assertTrue(value, key)
                    self.assertNotEqual(value, default[key], key)
                    self.assertEqual(Counter(PLACEHOLDER.findall(value)),
                                     Counter(PLACEHOLDER.findall(default[key])), key)


if __name__ == "__main__":
    unittest.main()
