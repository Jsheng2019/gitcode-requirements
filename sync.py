#!/usr/bin/env python3
# Usage: python3 sync.py [--repo owner/name] [--author login] -- needs the gitcode CLI, logged in

import argparse
import json
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

PAGE_SIZE = 100
MAX_PAGES = 50
TZ = timezone(timedelta(hours=8))
ACCEPTANCE_LABEL = "待验收"
BOILERPLATE = {"## 其他问题反馈", "请描述您要提供的问题或反馈"}
SUBMITTER_TAGS = {"刘金生"}
REPLY_LIMIT = 2000
TRUNCATED_NOTE = "\n\n> 这条回复较长，此处只保留开头部分，完整内容请到 GitCode 上的原 issue 查看。"
OUT = Path(__file__).resolve().parent / "data" / "issues.json"

TITLE_TAG = re.compile(r"^\s*(?:【([^】]+)】|\[([^\]]+)\])\s*")
BOLD_LABEL = re.compile(r"^\*\*(.+?)\*\*[：:]?\s*$")
BRACKET_LABEL = re.compile(r"^【(.+?)】[：:]?\s*$")
HEADING = re.compile(r"#{1,6}\s")
INTERNAL_RECORD = re.compile(r"内部记录[：:]\s*(https?://\S+)")


def gc(*args):
    proc = subprocess.run(["gitcode", *args, "--json"], capture_output=True, text=True)
    if proc.returncode != 0:
        sys.exit(f"gitcode {' '.join(args)} failed:\n{proc.stderr.strip()}")
    return json.loads(proc.stdout)


def fetch_issues(repo, author):
    issues = []
    for page in range(1, MAX_PAGES + 1):
        batch = gc("issue", "list", "-R", repo, "--state", "all", "--creator", author,
                   "--per-page", str(PAGE_SIZE), "--page", str(page))
        issues += batch
        if len(batch) < PAGE_SIZE:
            return issues
    sys.exit(f"stopped after {MAX_PAGES} pages of issues")


def login_of(user):
    return (user or {}).get("login") or ""


def clip(body):
    # The page is public, so a reply that is a whole pasted document keeps only its opening.
    if len(body) <= REPLY_LIMIT:
        return body
    cut = body.rfind("\n\n", 0, REPLY_LIMIT)
    kept = body[:cut if cut > REPLY_LIMIT // 2 else REPLY_LIMIT].rstrip()
    if kept.count("```") % 2:
        kept += "\n```"
    return kept + TRUNCATED_NOTE


def fmt(iso):
    if not iso:
        return None
    return datetime.fromisoformat(iso).astimezone(TZ).strftime("%Y-%m-%d %H:%M")


def is_type_tag(tag):
    lowered = tag.lower()
    return "需求" in tag or "问题" in tag or "bug" in lowered


def parse_title(raw):
    tags, rest = [], raw.strip()
    while match := TITLE_TAG.match(rest):
        tags.append(match.group(1) or match.group(2))
        rest = rest[match.end():]
    kind = next((kind_of(tag) for tag in tags if is_type_tag(tag)), "其他")
    kept = [tag for tag in tags if tag not in SUBMITTER_TAGS and not is_type_tag(tag)]
    return rest.strip(), kind, kept


def kind_of(tag):
    if "需求" in tag:
        return "需求"
    return "问题" if "问题" in tag or "bug" in tag.lower() else "其他"


def normalize_body(body):
    lines = [line.rstrip() for line in body.replace("\r\n", "\n").split("\n")]
    out = []
    fenced = False
    for line in lines:
        if line.strip() in BOILERPLATE:
            continue
        if line.lstrip().startswith(("```", "~~~")):
            fenced = not fenced
        elif not fenced:
            match = BRACKET_LABEL.match(line) or BOLD_LABEL.match(line)
            if match:
                line = f"#### {match.group(1).strip()}"
            if HEADING.match(line) and out and out[-1].strip():
                out.append("")
        out.append(line)
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip()


def summarize(body):
    lines = body.split("\n")
    text = None
    for index, line in enumerate(lines):
        if re.fullmatch(r"#{3,4}\s*功能描述", line.strip()):
            text = next((item for item in lines[index + 1:] if item.strip()), "")
            break
    if text is None:
        text = next((item for item in lines if item.strip() and not item.startswith("#")), "")
    text = re.sub(r"^\s*(?:[-*+]|\d+\.)\s+|^\*\*.+?\*\*[：:]?\s*", "", text)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"\*\*|`", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text if len(text) <= 140 else text[:139] + "…"


def priority_of(body):
    match = re.search(r"^#+\s*优先级\s*$\n+(.+)", body, flags=re.M)
    return re.sub(r"\s+", " ", match.group(1)).strip() if match else None


def build_record(repo, author, issue):
    comments = [
        {"author": login_of(comment.get("user")),
         "is_author": login_of(comment.get("user")) == author,
         "created_at": fmt(comment.get("created_at")),
         "body": clip(comment.get("body") or "")}
        for comment in gc("issue", "comments", str(issue["number"]), "-R", repo, "--limit", "0")
    ]
    labels = []
    for label in issue.get("labels") or []:
        if label["name"] not in [kept["name"] for kept in labels]:
            labels.append({"name": label["name"], "color": label.get("color") or ""})
    body = normalize_body(issue.get("body") or "")
    replies = [comment for comment in comments if not comment["is_author"]]
    if issue["state"] == "closed":
        status = "closed"
    elif any(label["name"] == ACCEPTANCE_LABEL for label in labels):
        status = "acceptance"
    else:
        status = "replied" if replies else "awaiting"
    title, kind, tags = parse_title(issue["title"])
    record = None
    for reply in replies:
        found = INTERNAL_RECORD.search(reply["body"])
        if found:
            record = found.group(1)
            break
    return {
        "number": int(issue["number"]),
        "url": issue["html_url"],
        "title": title,
        "type": kind,
        "tags": tags,
        "status": status,
        "priority": priority_of(body),
        "labels": labels,
        "created_at": fmt(issue.get("created_at")),
        "updated_at": fmt(issue.get("updated_at")),
        "closed_at": fmt(issue.get("closed_at")),
        "reply_count": len(replies),
        "last_reply_at": replies[-1]["created_at"] if replies else None,
        "internal_record": record,
        "summary": summarize(body),
        "body": body,
        "comments": comments,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default="gitcode-dev/euler-api-list")
    parser.add_argument("--author", default="liujinsheng7")
    args = parser.parse_args()
    issues = sorted(fetch_issues(args.repo, args.author), key=lambda issue: int(issue["number"]))
    records = [build_record(args.repo, args.author, issue) for issue in issues]
    counts = {}
    for record in records:
        counts[record["status"]] = counts.get(record["status"], 0) + 1
    payload = {
        "generated_at": datetime.now(TZ).strftime("%Y-%m-%d %H:%M"),
        "repo": args.repo,
        "repo_url": f"https://gitcode.com/{args.repo}",
        "author": args.author,
        "issues": records,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"wrote {OUT.relative_to(Path.cwd()) if OUT.is_relative_to(Path.cwd()) else OUT}: "
          f"{len(records)} issues {counts}")


if __name__ == "__main__":
    main()
