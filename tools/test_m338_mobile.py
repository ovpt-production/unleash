"""Render contract on a series of captured top-bar DOM rectangles."""
import json
import os
from pathlib import Path
import unittest


def area_inside(a, b):
    x, y, w, h = a
    u, v, s, t = b
    return max(0, min(x+w, u+s) - max(x, u)) * max(0, min(y+h, v+t) - max(y, v))


class Header(unittest.TestCase):
    def test_mobile_brand_not_covered(self):
        rows = [json.loads(x) for x in Path(os.environ["M338_GEOMETRY"]).read_text().splitlines()]
        app = [x for x in rows if x["site"] == "unleash.airgap"]
        self.assertTrue(app, "Unleash measurements required")
        frame = app[-1]["haut"]
        logo = next(rect for tag, _, rect in frame if tag == 'IMG')
        buttons = {name:rect for tag, name, rect in frame if tag == 'BUTTON' and name}
        self.assertIn("topbar-action-inbox-trigger", buttons)
        self.assertIn("global-health-pill", buttons)
        overlaps = {k:area_inside(logo, rect) for k, rect in buttons.items()}
        self.assertEqual(sum(overlaps.values()), 0, overlaps)

    def test_touching_edges_are_allowed(self):
        self.assertEqual(area_inside([0, 0, 50, 20], [50, 0, 34, 34]), 0)


if __name__ == "__main__":
    unittest.main()
