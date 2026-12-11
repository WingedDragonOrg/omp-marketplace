#!/usr/bin/env python3
"""Inventory, overlap-rank and validate a managed skill library.

Stdlib only on purpose: the omp environment frequently has no PyYAML, so the
frontmatter parser here is deliberately minimal (two flat keys is the whole
contract for a managed skill).

    python3 skill_audit.py inventory <skills-dir>
    python3 skill_audit.py overlap   <skills-dir> [--top 25] [--min 0.12]
    python3 skill_audit.py validate  <skills-dir> [--extra-roots DIR ...]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from itertools import combinations

FRONTMATTER_RE = re.compile(r"^---\n(.*?)\n---\n", re.S)
GROUP_FRONTMATTER_RE = re.compile(r"^(?:\ufeff)?---\r?\n([\s\S]*?)\r?\n---\r?\n\r?\n")
GROUP_MARKER = "<!-- auto-learn-scope managed skill group index -->"
KEY_RE = re.compile(r"^([A-Za-z_][\w-]*):\s*(.*)$")
WORD_RE = re.compile(r"[a-z0-9_./-]{4,}")
CJK_RE = re.compile(r"[\u4e00-\u9fff]{2}")
LINK_RE = re.compile(r"skill://([A-Za-z0-9][A-Za-z0-9._~%/-]*)")
FENCE_RE = re.compile(r"^\s{0,3}(```|~~~)")
BUNDLE_RE = re.compile(r"^(scripts|references|assets)/")
BUNDLE_DIRS = {"scripts", "references", "assets"}


def parse_frontmatter(text: str) -> tuple[dict | None, str | None]:
    """Return (mapping, error). Only flat `key: value` lines are legal here."""
    m = FRONTMATTER_RE.match(text)
    if not m:
        return None, "no frontmatter block"
    out: dict[str, str] = {}
    for line in m.group(1).split("\n"):
        if not line.strip():
            continue
        if line[:1].isspace():
            return None, "indented/multiline frontmatter value"
        km = KEY_RE.match(line)
        if not km:
            return None, f"unparsed frontmatter line: {line[:60]!r}"
        key, raw = km.group(1), km.group(2).strip()
        if len(raw) > 1 and raw[0] == raw[-1] == '"':
            try:
                raw = json.loads(raw)
            except ValueError as exc:
                return None, f"{key}: bad quoted value ({exc})"
        elif len(raw) > 1 and raw[0] == raw[-1] == "'":
            raw = raw[1:-1].replace("''", "'")
        out[key] = raw
    return out, None


def is_group_index(text: str) -> bool:
    """Match the producer's marker: first line after frontmatter and one blank line."""
    match = GROUP_FRONTMATTER_RE.match(text)
    return bool(match and text[match.end():].splitlines()[:1] == [GROUP_MARKER])


def parse_group_frontmatter(text: str) -> tuple[dict | None, str | None]:
    """Read the producer index's top-level name/description without parsing nested state."""
    match = GROUP_FRONTMATTER_RE.match(text)
    if not match:
        return None, "no frontmatter block"
    out = {}
    for line in match.group(1).splitlines():
        if not line or line[:1].isspace():
            continue
        key_match = KEY_RE.match(line)
        if not key_match:
            continue
        key, raw = key_match.group(1), key_match.group(2).strip()
        if key not in ("name", "description"):
            continue
        if len(raw) > 1 and raw[0] == raw[-1] == '"':
            try:
                raw = json.loads(raw)
            except ValueError as exc:
                return None, f"{key}: bad quoted value ({exc})"
        elif len(raw) > 1 and raw[0] == raw[-1] == "'":
            raw = raw[1:-1].replace("''", "'")
        out[key] = raw
    return out, None


def _extra_files(directory: str) -> list[str]:
    return sorted(
        os.path.relpath(os.path.join(dp, filename), directory)
        for dp, _, files in os.walk(directory)
        for filename in files
        if os.path.relpath(os.path.join(dp, filename), directory) != "SKILL.md"
    )


def _scan_directory(directory: str, relative: str, include_extra_files: bool) -> dict | None:
    """Return a skill or group node; ordinary directories are not skills."""
    if not os.path.isdir(directory):
        return None
    index = os.path.join(directory, "SKILL.md")
    if os.path.lexists(index):
        with open(index, encoding="utf-8") as source:
            text = source.read()
        if is_group_index(text):
            children = []
            directory_is_symlink = os.path.islink(directory)
            if not directory_is_symlink:
                for child in sorted(os.listdir(directory)):
                    if child == "SKILL.md":
                        continue
                    child_directory = os.path.join(directory, child)
                    if not os.path.isdir(child_directory):
                        continue
                    node = _scan_directory(
                        child_directory, f"{relative}/{child}", include_extra_files
                    )
                    if node is not None:
                        children.append(node)
            return {
                "kind": "group",
                "relative": relative,
                "dir": directory,
                "path": index,
                "text": text,
                "index_symlink": os.path.islink(index),
                "directory_symlink": directory_is_symlink,
                "children": children,
            }
        return {
            "kind": "skill",
            "relative": relative,
            "directory_name": os.path.basename(directory),
            "dir": directory,
            "path": index,
            "text": text,
            "extra": _extra_files(directory) if include_extra_files and not os.path.islink(directory) else [],
        }

    # Never recurse through an unindexed symlink. It may point outside this library.
    if os.path.islink(directory):
        return None
    children = []
    for child in sorted(os.listdir(directory)):
        child_directory = os.path.join(directory, child)
        if not os.path.isdir(child_directory):
            continue
        node = _scan_directory(child_directory, f"{relative}/{child}", include_extra_files)
        if node is not None:
            children.append(node)
    if not children:
        return None
    return {
        "kind": "group",
        "relative": relative,
        "dir": directory,
        "path": None,
        "text": "",
        "index_symlink": False,
        "directory_symlink": False,
        "children": children,
    }


def _skill_entry(node: dict, group: str | None, include_extra_files: bool) -> dict:
    text = node["text"]
    fm, error = parse_frontmatter(text)
    entry = {
        "name": node["relative"],
        "relative": node["relative"],
        "directory_name": node["directory_name"],
        "group": group,
        "dir": node["dir"],
        "path": node["path"],
        "extra": node["extra"] if include_extra_files else [],
        "text": text,
        "fm": fm,
        "err": error,
        "has_skill_file": True,
        "mtime": os.path.getmtime(node["path"]),
        "skill_name": fm.get("name") if fm is not None else None,
    }
    return entry


def _collect_node(node: dict, parent_group: str | None, skills: list[dict], groups: list[dict], include_extra_files: bool) -> None:
    if node["kind"] == "skill":
        skills.append(_skill_entry(node, parent_group, include_extra_files))
        return
    groups.append({
        "name": node["relative"],
        "relative": node["relative"],
        "dir": node["dir"],
        "path": node["path"],
        "text": node["text"],
        "index_symlink": node["index_symlink"],
        "directory_symlink": node["directory_symlink"],
    })
    for child in node["children"]:
        _collect_node(child, node["relative"], skills, groups, include_extra_files)


def scan_library(root: str, *, include_extra_files: bool = True) -> tuple[list[dict], list[dict]]:
    skills = []
    groups = []
    for name in sorted(os.listdir(root)):
        directory = os.path.join(root, name)
        if not os.path.isdir(directory):
            continue
        node = _scan_directory(directory, name, include_extra_files)
        if node is None:
            # Preserve the historical flat-library error row for a root directory
            # that has no SKILL.md and is not a recognizable group.
            skills.append({
                "name": name,
                "relative": name,
                "directory_name": name,
                "group": None,
                "dir": directory,
                "path": os.path.join(directory, "SKILL.md"),
                "extra": [],
                "text": "",
                "fm": None,
                "err": "missing SKILL.md",
                "skill_name": None,
                "has_skill_file": False,
            })
            continue
        _collect_node(node, None, skills, groups, include_extra_files)
    return skills, groups


def load(root: str, *, include_extra_files: bool = True) -> list[dict]:
    skills, _ = scan_library(root, include_extra_files=include_extra_files)
    return skills

def body_tokens(text: str) -> set[str]:
    body = FRONTMATTER_RE.sub("", text).lower()
    return set(WORD_RE.findall(body)) | set(CJK_RE.findall(body))


def jaccard(a: set, b: set) -> float:
    if not a or not b:
        return 0.0
    intersection = len(a & b)
    return intersection / (len(a) + len(b) - intersection)


def cmd_inventory(args) -> int:
    skills = load(args.dir)
    print(f"{len(skills)} skills in {args.dir}\n")
    print(f"{'skill':<50}{'desc':>6}{'bytes':>8}{'chars':>8}  extra")
    for s in skills:
        if s["err"] and s["fm"] is None:
            print(f"{s['name']:<50}{'-':>6}{'-':>8}{'-':>8}  !! {s['err']}")
            continue
        desc = s["fm"].get("description", "")
        with open(s["path"], "rb") as source:
            raw = source.read()
        print(
            f"{s['name']:<50}{len(desc):>6}{len(raw):>8}{len(s['text']):>8}"
            f"  {','.join(s['extra']) if s['extra'] else '-'}"
        )
    print(
        "\nbytes vs chars differ on CJK text — compare mtime, never size, when checking"
        "\nwhether a file you did not intend to touch was rewritten."
    )
    return 0


def cmd_overlap(args) -> int:
    skills = [s for s in load(args.dir, include_extra_files=False) if s["fm"]]
    tokens = {s["relative"]: body_tokens(s["text"]) for s in skills}
    descriptions = {
        s["relative"]: body_tokens(s["fm"].get("description", ""))
        for s in skills
    }
    pairs = []
    for left, right in combinations(sorted(tokens), 2):
        body = jaccard(tokens[left], tokens[right])
        desc = jaccard(descriptions[left], descriptions[right])
        score = 0.7 * body + 0.3 * desc
        if score >= args.min:
            pairs.append((score, body, desc, left, right))
    pairs.sort(reverse=True)
    print(f"{len(pairs)} candidate pairs at score >= {args.min} (ranked, top {args.top})\n")
    print(f"{'score':>6}{'body':>7}{'desc':>7}  pair")
    for score, body, desc, left, right in pairs[: args.top]:
        print(f"{score:>6.3f}{body:>7.3f}{desc:>7.3f}  {left}  +  {right}")
    print(
        "\nRanking is a lead, not a verdict: read both bodies and merge only when the"
        "\ndecision criterion and evidence sources are the same."
    )
    return 0


def _bundle_resource_exists(directory: str, relative_parts: list[str]) -> bool:
    candidate = os.path.join(directory, *relative_parts)
    if not os.path.isfile(candidate):
        return False
    try:
        base = os.path.realpath(directory)
        target = os.path.realpath(candidate)
        return os.path.commonpath((base, target)) == base
    except (OSError, ValueError):
        return False


def _link_exists(
    target: str,
    flat_names: set[str],
    group_paths: set[str],
    skill_paths: dict[str, list[str]],
) -> bool:
    from urllib.parse import unquote

    parts = [unquote(part) for part in target.split("/")]
    if not parts or any(not part or part in (".", "..") or "\\" in part or "/" in part for part in parts):
        return False
    relative = "/".join(parts)
    if len(parts) == 1 and relative in flat_names:
        return True
    if relative in group_paths or relative in skill_paths:
        return True
    if parts[-1] == "SKILL.md":
        index_owner = "/".join(parts[:-1])
        return index_owner in group_paths or index_owner in skill_paths
    for split in range(len(parts) - 1, 0, -1):
        owner = "/".join(parts[:split])
        resource = parts[split:]
        if resource[0] not in BUNDLE_DIRS:
            continue
        for directory in skill_paths.get(owner, []):
            if _bundle_resource_exists(directory, resource):
                return True
    return False

def cmd_validate(args) -> int:
    skills, groups = scan_library(args.dir)
    flat_names = {s["name"] for s in skills if s["group"] is None}
    all_group_paths = {g["relative"] for g in groups}
    group_paths = {g["relative"] for g in groups if g["path"]}
    skill_paths: dict[str, list[str]] = {}
    for skill in skills:
        if skill["has_skill_file"]:
            skill_paths.setdefault(skill["relative"], []).append(skill["dir"])
    for root in args.extra_roots:
        if not os.path.isdir(root):
            continue
        flat_names |= {n for n in os.listdir(root) if os.path.isdir(os.path.join(root, n))}
        extra_skills, extra_groups = scan_library(root, include_extra_files=False)
        for skill in extra_skills:
            if skill["has_skill_file"]:
                skill_paths.setdefault(skill["relative"], []).append(skill["dir"])
        all_group_paths.update(group["relative"] for group in extra_groups)
        group_paths.update(group["relative"] for group in extra_groups if group["path"])

    problems = []
    for skill in skills:
        name = skill["name"]
        if skill["fm"] is None:
            problems.append((name, skill["err"]))
            continue
        keys = sorted(skill["fm"])
        if keys != ["description", "name"]:
            problems.append((name, f"frontmatter keys {keys}, expected ['description', 'name']"))
        if skill["group"] is None and skill["fm"].get("name") != skill["directory_name"]:
            problems.append((name, f"frontmatter name {skill['fm'].get('name')!r} != directory"))
        if not skill["fm"].get("description", "").strip():
            problems.append((name, "empty description"))
        stray = [f for f in skill["extra"] if not BUNDLE_RE.match(f) or "__pycache__" in f or f.endswith(".DS_Store")]
        if stray:
            problems.append((name, f"files outside scripts/ references/ assets/: {', '.join(stray)}"))
        fences = sum(1 for line in skill["text"].split("\n") if FENCE_RE.match(line))
        if fences % 2:
            problems.append((name, f"odd number of code fences ({fences})"))

    direct_members: dict[str, list[dict]] = {}
    for skill in skills:
        if skill["group"] is None or skill["fm"] is None:
            continue
        direct_members.setdefault(skill["group"], []).append(skill)
    for group, members in sorted(direct_members.items()):
        names: dict[str, dict] = {}
        for member in members:
            member_name = member["fm"].get("name")
            if not member_name:
                continue
            previous = names.get(member_name)
            if previous:
                problems.append((
                    group,
                    f"duplicate skill name {member_name!r} in group: "
                    f"{previous['relative']} and {member['relative']}",
                ))
            else:
                names[member_name] = member

    for group in groups:
        name = group["name"]
        if group["directory_symlink"]:
            problems.append((name, "group directory is a symlink"))
        if group["index_symlink"]:
            problems.append((name, "group index is a symlink"))
        if group["path"] is None:
            continue
        metadata, error = parse_group_frontmatter(group["text"])
        if error:
            problems.append((name, f"group index {error}"))
            continue
        if metadata.get("name") != os.path.basename(group["relative"]):
            problems.append((name, f"group index name {metadata.get('name')!r} != directory"))
        if not str(metadata.get("description", "")).strip():
            problems.append((name, "group index has empty description"))

    children_by_parent: dict[str, list[dict]] = {}
    for group in groups:
        parent = group["relative"].rpartition("/")[0]
        if parent in all_group_paths:
            children_by_parent.setdefault(parent, []).append(group)
    for parent, child_groups in sorted(children_by_parent.items()):
        for child_group in child_groups:
            child_name = os.path.basename(child_group["relative"])
            for member in direct_members.get(parent, []):
                if member["skill_name"] == child_name or member["directory_name"] == child_name:
                    problems.append((
                        parent,
                        f'child group "{child_name}" conflicts with a direct skill name or directory',
                    ))

    sources = [(skill["name"], skill["text"]) for skill in skills]
    sources.extend((group["name"], group["text"]) for group in groups if group["path"])
    for source_name, text in sources:
        for raw_target in sorted(set(LINK_RE.findall(text))):
            target = raw_target.rstrip(".,;:!?")
            if not _link_exists(target, flat_names, group_paths, skill_paths):
                problems.append((source_name, f"dangling skill://{target}"))

    print(f"checked {len(skills)} skills in {args.dir}")
    if not problems:
        print("OK: frontmatter, naming, layout, fences and skill:// links all consistent")
        return 0
    for name, message in problems:
        print(f"FAIL {name}: {message}")
    print(f"\n{len(problems)} problem(s)")
    return 1

def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    inv = sub.add_parser("inventory", help="one row per skill: description length, size, extra files")
    inv.add_argument("dir")
    inv.set_defaults(func=cmd_inventory)

    ov = sub.add_parser("overlap", help="rank skill pairs by token overlap to surface merge candidates")
    ov.add_argument("dir")
    ov.add_argument("--top", type=int, default=25)
    ov.add_argument("--min", type=float, default=0.12)
    ov.set_defaults(func=cmd_overlap)

    val = sub.add_parser("validate", help="structural + link check; exits non-zero on any problem")
    val.add_argument("dir")
    val.add_argument("--extra-roots", nargs="*", default=[], help="other skill roots that skill:// links may target")
    val.set_defaults(func=cmd_validate)

    args = p.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
