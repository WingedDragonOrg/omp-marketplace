#!/usr/bin/env python3
"""Regression tests for flat and grouped managed-skill auditing."""

from __future__ import annotations

import contextlib
import importlib.util
import io
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

SCRIPT = Path(__file__).with_name("skill_audit.py")
spec = importlib.util.spec_from_file_location("skill_audit", SCRIPT)
audit = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(audit)

GROUP_MARKER = "<!-- auto-learn-scope managed skill group index -->"


def write_skill(directory: Path, name: str, description: str, body: str) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: {description}\n---\n\n{body}\n",
        encoding="utf-8",
    )


def write_group(directory: Path, name: str, description: str, links: str) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "SKILL.md").write_text(
        "---\n"
        f"name: {name}\n"
        f"description: {description}\n"
        "revision: 0123456789abcdef0123456789abcdef\n"
        "summaryState:\n"
        "  status: stale\n"
        "  generation: 0\n"
        "---\n\n"
        f"{GROUP_MARKER}\n\n"
        f"# {name}\n\n"
        f"{links}\n",
        encoding="utf-8",
    )


def invoke(command, directory: Path, **kwargs) -> tuple[int, str]:
    values = {"dir": str(directory), "top": 25, "min": 0.0, "extra_roots": []}
    values.update(kwargs)
    args = SimpleNamespace(**values)
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        status = command(args)
    return status, output.getvalue()


class SkillAuditGroupedTests(unittest.TestCase):
    def test_inventory_overlap_and_validate_include_grouped_leaves_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "managed-skills"
            write_skill(root / "flat-skill", "flat-skill", "Flat skill", "common diagnostic workflow and evidence")
            write_group(
                root / "engineering",
                "engineering",
                "Engineering guides",
                "- Group: database — Database guides\n"
                "  Read: skill://engineering/database/SKILL.md\n"
                "- Skill: diagnostics — Diagnostic guide\n"
                "  Read: skill://engineering/metrics/SKILL.md",
            )
            write_skill(
                root / "engineering" / "metrics",
                "shared-diagnostics",
                "Diagnostic guide",
                "common diagnostic workflow and incident evidence",
            )
            write_group(
                root / "engineering" / "database",
                "database",
                "Database guides",
                "- Skill: shared-diagnostics — Database diagnostic guide\n"
                "  Read: skill://engineering/database/postgres/SKILL.md",
            )
            write_skill(
                root / "engineering" / "database" / "postgres",
                "shared-diagnostics",
                "Database diagnostic guide",
                "common diagnostic workflow and query evidence",
            )

            # Ordinary user content must neither create skills nor spoof a group index.
            (root / "engineering" / "assets").mkdir()
            (root / "engineering" / "assets" / "note.md").write_text(GROUP_MARKER, encoding="utf-8")
            (root / "engineering" / "scripts").mkdir()
            (root / "engineering" / "scripts" / "helper.py").write_text("pass\n", encoding="utf-8")
            (root / "engineering" / "metrics" / "assets").mkdir()
            (root / "engineering" / "metrics" / "assets" / "note.md").write_text(GROUP_MARKER, encoding="utf-8")
            with (root / "engineering" / "metrics" / "SKILL.md").open("a", encoding="utf-8") as skill:
                skill.write(f"\n{GROUP_MARKER}\n")

            skills = audit.load(str(root))
            self.assertEqual(
                {entry["name"] for entry in skills},
                {"flat-skill", "engineering/metrics", "engineering/database/postgres"},
            )
            self.assertEqual(sum(entry["fm"]["name"] == "shared-diagnostics" for entry in skills), 2)
            self.assertEqual(len(skills), 3)

            status, inventory = invoke(audit.cmd_inventory, root)
            self.assertEqual(status, 0)
            self.assertTrue(inventory.startswith(f"3 skills in {root}\n"))
            self.assertIn("engineering/metrics", inventory)
            self.assertIn("engineering/database/postgres", inventory)
            self.assertNotIn("!!", inventory)

            status, overlap = invoke(audit.cmd_overlap, root)
            self.assertEqual(status, 0)
            self.assertTrue(overlap.startswith("3 candidate pairs at score >= 0.0"))
            self.assertIn("engineering/metrics", overlap)
            self.assertIn("engineering/database/postgres", overlap)

            status, validation = invoke(audit.cmd_validate, root)
            self.assertEqual(status, 0, validation)
            self.assertTrue(validation.startswith(f"checked 3 skills in {root}\n"))
            self.assertIn("OK:", validation)

    def test_duplicate_names_in_one_group_are_reported_without_overwriting(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "managed-skills"
            write_group(root / "group", "group", "Group guides", "")
            write_skill(root / "group" / "first", "duplicate-name", "First", "first diagnostic evidence")
            write_skill(root / "group" / "second", "duplicate-name", "Second", "second diagnostic evidence")

            skills = audit.load(str(root))
            self.assertEqual(len(skills), 2)
            self.assertEqual({entry["name"] for entry in skills}, {"group/first", "group/second"})

            status, overlap = invoke(audit.cmd_overlap, root)
            self.assertEqual(status, 0)
            self.assertIn("group/first", overlap)
            self.assertIn("group/second", overlap)

            status, validation = invoke(audit.cmd_validate, root)
            self.assertEqual(status, 1)
            self.assertIn("duplicate skill name 'duplicate-name'", validation)

    def test_group_marker_must_be_in_producer_position(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "managed-skills"
            write_skill(
                root / "ordinary",
                "ordinary",
                "Ordinary user skill",
                f"# User content\n\n{GROUP_MARKER}",
            )
            skills = audit.load(str(root))
            self.assertEqual(len(skills), 1)
            self.assertEqual(skills[0]["name"], "ordinary")
            status, validation = invoke(audit.cmd_validate, root)
            self.assertEqual(status, 0, validation)



    def test_bundle_links_resolve_and_missing_or_traversing_targets_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "managed-skills"
            extra = Path(tmp) / "extra-skills"
            flat = root / "flat-skill"
            write_skill(
                flat,
                "flat-skill",
                "Flat skill",
                "See skill://flat-skill/references/guide.md, "
                "skill://flat-skill/scripts/run.py, skill://flat-skill/assets/cover.bin, "
                "skill://extra-00/references/guide.md, "
                "and skill://engineering/database/leaf/references/guide.md.",
            )
            (flat / "references").mkdir()
            (flat / "references" / "guide.md").write_text("reference\n", encoding="utf-8")
            (flat / "scripts").mkdir()
            (flat / "scripts" / "run.py").write_text("pass\n", encoding="utf-8")
            (flat / "assets").mkdir()
            (flat / "assets" / "cover.bin").write_bytes(b"cover")

            write_group(
                root / "engineering",
                "engineering",
                "Engineering guides",
                "Read: skill://engineering/database/SKILL.md",
            )
            write_group(
                root / "engineering" / "database",
                "database",
                "Database guides",
                "Read: skill://engineering/database/leaf/SKILL.md",
            )
            leaf = root / "engineering" / "database" / "leaf"
            write_skill(
                leaf,
                "logical-leaf",
                "Leaf guide",
                "See skill://engineering/database/leaf/references/guide.md.",
            )
            (leaf / "references").mkdir()
            (leaf / "references" / "guide.md").write_text("group reference\n", encoding="utf-8")

            extra_skill = extra / "extra-00"
            write_skill(extra_skill, "extra-00", "Extra skill", "extra content")
            (extra_skill / "references").mkdir()
            (extra_skill / "references" / "guide.md").write_text("extra reference\n", encoding="utf-8")

            status, validation = invoke(audit.cmd_validate, root, extra_roots=[str(extra)])
            self.assertEqual(status, 0, validation)

            with (flat / "SKILL.md").open("a", encoding="utf-8") as skill:
                skill.write(
                    "\nBad links: skill://unknown-skill/SKILL.md, "
                    "skill://flat-skill/references/missing.md, "
                    "skill://flat-skill/../outside.md.\n"
                )
            status, validation = invoke(audit.cmd_validate, root, extra_roots=[str(extra)])
            self.assertEqual(status, 1)
            self.assertIn("dangling skill://unknown-skill/SKILL.md", validation)
            self.assertIn("dangling skill://flat-skill/references/missing.md", validation)
            self.assertIn("dangling skill://flat-skill/../outside.md", validation)


if __name__ == "__main__":
    unittest.main()
