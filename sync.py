#!/usr/bin/env python3
# Usage: python3 sync.py -- needs the gitcode CLI, logged in

import json
import re
import subprocess
import time
from collections import deque
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO = "gitcode-dev/euler-api-list"
AUTHORS = ["liujinsheng7", "wangwq129"]
LABELS = ["Ascend", "boostkit", "cann", "openEuler", "openGauss", "openlibing", "openUBMC"]
KEYWORDS = ["计算"]
TZ = timezone(timedelta(hours=8))
ACCEPTANCE_LABEL = "待验收"
REJECTED_STATE = "已拒绝"
BOILERPLATE = {"## 其他问题反馈", "请描述您要提供的问题或反馈"}
SUBMITTER_TAGS = {"刘金生"}
REPLY_LIMIT = 2000
TRUNCATED_NOTE = "\n\n> 这条回复较长，此处只保留开头部分，完整内容请到 GitCode 上的原 issue 查看。"
DATA = Path(__file__).resolve().parent / "data"
INDEX = DATA / "issues.json"
DETAILS = DATA / "details"
REQUESTS_PER_MINUTE = 46

TITLE_TAG = re.compile(r"^\s*(?:【([^】]+)】|\[([^\]]+)\])\s*")
BOLD_LABEL = re.compile(r"^\*\*(.+?)\*\*[：:]?\s*$")
BRACKET_LABEL = re.compile(r"^【(.+?)】[：:]?\s*$")
HEADING = re.compile(r"#{1,6}\s")
INTERNAL_RECORD = re.compile(r"内部记录[：:]\s*(https?://\S+)")


class Pacer:
    # GitCode answers about 50 requests a minute; past that, requests hang for ~16 seconds and are cut off.
    def __init__(self, limit=REQUESTS_PER_MINUTE, window=60):
        self.limit, self.window, self.sent = limit, window, deque()

    def wait(self):
        while True:
            now = time.monotonic()
            while self.sent and now - self.sent[0] >= self.window:
                self.sent.popleft()
            if len(self.sent) < self.limit:
                break
            time.sleep(self.window - (now - self.sent[0]) + 0.5)
        self.sent.append(time.monotonic())


PACER = Pacer()


def gc(endpoint, paginate=False):
    PACER.wait()
    proc = subprocess.run(["gitcode", "--no-update-check", "api", endpoint]
                          + (["--paginate", "--slurp"] if paginate else []),
                          capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"gitcode api {endpoint} failed:\n{proc.stderr.strip()}")
    result = json.loads(proc.stdout)
    if paginate:
        PACER.sent.extend([time.monotonic()] * -(-len(result) // 100))
    return result


def comments_of(number):
    endpoint = f"repos/{REPO}/issues/{number}/comments?per_page=100&page=1"
    for attempt in range(4):
        try:
            return gc(endpoint)
        except RuntimeError:
            if attempt == 3:
                raise
            # A dropped request means the minute's allowance is spent, so wait for it to come back.
            time.sleep(30 * (attempt + 1))


def fmt(iso):
    if not iso:
        return None
    return datetime.fromisoformat(iso).astimezone(TZ).strftime("%Y-%m-%d %H:%M")


def login_of(user):
    return (user or {}).get("login") or ""


def label_names(issue):
    return list(dict.fromkeys(label["name"] for label in issue.get("labels") or []))


def followed_by(issue):
    reasons = []
    if login_of(issue.get("user")) in AUTHORS:
        reasons.append("author")
    if {name.lower() for name in label_names(issue)} & {name.lower() for name in LABELS}:
        reasons.append("label")
    if any(keyword in issue["title"] for keyword in KEYWORDS):
        reasons.append("keyword")
    return reasons


def is_type_tag(tag):
    lowered = tag.lower()
    return "需求" in tag or "问题" in tag or "bug" in lowered


def kind_of(tag):
    if "需求" in tag:
        return "需求"
    return "问题" if "问题" in tag or "bug" in tag.lower() else "其他"


def parse_title(raw):
    tags, rest = [], raw.strip()
    while match := TITLE_TAG.match(rest):
        tags.append(match.group(1) or match.group(2))
        rest = rest[match.end():]
    kind = next((kind_of(tag) for tag in tags if is_type_tag(tag)), "其他")
    kept = [tag for tag in tags if tag not in SUBMITTER_TAGS and not is_type_tag(tag)]
    return rest.strip(), kind, kept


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


def priority_of(body):
    match = re.search(r"^#+\s*优先级\s*$\n+(.+)", body, flags=re.M)
    return re.sub(r"\s+", " ", match.group(1)).strip() if match else None


def clip(body):
    # The page is public, so a reply that is a whole pasted document keeps only its opening.
    if len(body) <= REPLY_LIMIT:
        return body
    cut = body.rfind("\n\n", 0, REPLY_LIMIT)
    kept = body[:cut if cut > REPLY_LIMIT // 2 else REPLY_LIMIT].rstrip()
    if kept.count("```") % 2:
        kept += "\n```"
    return kept + TRUNCATED_NOTE


def cached_comments(issue, path):
    # An issue whose update time and comment count are unchanged keeps the replies fetched last time.
    if path.exists():
        try:
            previous = json.loads(path.read_text(encoding="utf-8"))
        except ValueError:
            return None
        if (previous.get("issue_updated_at") == fmt(issue.get("updated_at"))
                and previous.get("comment_count") == issue.get("comments", 0)):
            return previous["comments"]
    return None


def build_record(issue, path):
    author = login_of(issue.get("user"))
    comments = cached_comments(issue, path) or [
        {"author": login_of(comment.get("user")),
         "is_author": login_of(comment.get("user")) == author,
         "created_at": fmt(comment.get("created_at")),
         "body": clip(comment.get("body") or "")}
        for comment in comments_of(issue["number"])
    ]
    replies = [comment for comment in comments if not comment["is_author"]]
    labels = [{"name": label["name"], "color": label.get("color") or ""} for label in issue.get("labels") or []]
    labels = list({label["name"]: label for label in labels}.values())
    if issue["state"] == "closed":
        status = "rejected" if issue.get("issue_state") == REJECTED_STATE else "closed"
    elif any(label["name"] == ACCEPTANCE_LABEL for label in labels):
        status = "acceptance"
    else:
        status = "replied" if replies else "awaiting"
    title, kind, tags = parse_title(issue["title"])
    body = normalize_body(issue.get("body") or "")
    record = None
    for reply in replies:
        found = INTERNAL_RECORD.search(reply["body"])
        if found:
            record = found.group(1)
            break
    number = int(issue["number"])
    summary = {
        "number": number,
        "url": issue["html_url"],
        "title": title,
        "type": kind,
        "tags": tags,
        "status": status,
        "author": author,
        "labels": labels,
        "created_at": fmt(issue.get("created_at")),
        "updated_at": fmt(issue.get("updated_at")),
        "closed_at": fmt(issue.get("finished_at")),
        "reply_count": len(replies),
        "followed_by": followed_by(issue),
    }
    detail = {
        "number": number,
        "issue_updated_at": fmt(issue.get("updated_at")),
        "comment_count": issue.get("comments") or 0,
        "body": body,
        "priority": priority_of(body),
        "internal_record": record,
        "comments": comments,
    }
    return summary, detail


def main():
    issues = [issue for issue in gc("repos/" + REPO + "/issues?state=all&per_page=100", paginate=True) if followed_by(issue)]
    issues.sort(key=lambda issue: int(issue["number"]))
    DETAILS.mkdir(parents=True, exist_ok=True)
    paths = {int(issue["number"]): DETAILS / f"{issue['number']}.json" for issue in issues}
    to_fetch = [issue for issue in issues if cached_comments(issue, paths[int(issue["number"])]) is None]
    minutes = round(len(to_fetch) * 60 / REQUESTS_PER_MINUTE / 60)
    print(f"{len(issues)} issues followed, fetching replies for {len(to_fetch)} (about {minutes} minutes)", flush=True)
    summaries = []
    for done, issue in enumerate(issues, 1):
        summary, detail = build_record(issue, paths[int(issue["number"])])
        paths[summary["number"]].write_text(
            json.dumps(detail, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        summaries.append(summary)
        if done % 50 == 0 or done == len(issues):
            print(f"{done}/{len(issues)}", flush=True)
    numbers = set(paths)
    for stale in DETAILS.glob("*.json"):
        if int(stale.stem) not in numbers:
            stale.unlink()
    payload = {
        "generated_at": datetime.now(TZ).strftime("%Y-%m-%d %H:%M"),
        "repo": REPO,
        "repo_url": f"https://gitcode.com/{REPO}",
        "follow": {"authors": AUTHORS, "labels": LABELS, "keywords": KEYWORDS},
        "issues": summaries,
    }
    INDEX.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    counts = {}
    for summary in summaries:
        counts[summary["status"]] = counts.get(summary["status"], 0) + 1
    print(f"wrote {INDEX.name} and {len(summaries)} detail files: {counts}")


if __name__ == "__main__":
    main()
