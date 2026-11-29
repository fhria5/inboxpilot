#!/usr/bin/env python3
"""Push local branch phase-5-2-branding-security to fhria5/inboxpilot via the
GitHub REST API (Git Data API), replaying local commits faithfully: same
messages, authors, committers and dates. No force push, no git credentials.

Two modes:
  * First push (branch does not exist remotely): replay every local commit
    in cc9a0cd..HEAD, parented on the remote main head (cc9a0cd), then
    create refs/heads/phase-5-2-branding-security.
  * Incremental push (branch exists): replay only the local commits after
    the last pushed one (tracked in .push-state.json) on top of the remote
    branch head, then PATCH the ref (fast-forward only).

Why replay instead of `git push`: the sandbox has no GitHub credentials
(`git push` fails: could not read Username). API-created commits get NEW
SHAs (same content, messages, authors, dates — blob SHAs verified
identical), so local and remote histories share content but not commit
IDs. Never `git pull` / `git push` this branch from the local clone;
use this script for every push.

Flow per commit (oldest first):
  git diff-tree -> changed files vs parent
  POST git/blobs (changed files only) -> blob SHAs (verified vs local)
  POST git/trees (base_tree = parent tree) -> new tree
  POST git/commits (message, author, committer, parents) -> new commit
Then create or PATCH the branch ref, and verify (ref SHA + sample file
blob SHAs against local).

Usage:
  python3 gh_push_branch.py [--dry-run] [--branch NAME] [--base-ref REF]
      [--base-local SHA] [--base-remote SHA]
    --dry-run : read-only checks (repo, refs, local commits) — no writes
    --branch NAME : branch to push (default: phase-5-2-branding-security)
    --base-ref REF : remote base ref for a first push (default: main)
    --base-local SHA : local fork point; commits after it are replayed
      (default: cc9a0cd, the main head the submission branch forked from)
    --base-remote SHA : expected remote head of --base-ref, used for the
      safety check (default: same as --base-local)
  A feature branch forks from the submission branch, so it is pushed with
  e.g. --branch feature/6.1-action-risk-preview --base-ref
  phase-5-2-branding-security --base-local <fork-point-local-sha>
  --base-remote <submission-branch-remote-head>. State is tracked per
  branch in .push-state.json (default branch) or
  .push-state-<branch>.json (other branches).

No secret is stored in this file. The credential reaches the request only
through dynamic_credentials.add_surrogate_to_request.
"""
import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

API = "https://api.github.com"
OWNER = "fhria5"
REPO = "inboxpilot"
DEFAULT_BRANCH = "phase-5-2-branding-security"
BRANCH = DEFAULT_BRANCH
BASE_REF = "main"
CONNECTION = "custom.github"
ALLOWED_HOSTS = ["api.github.com"]
REPO_DIR = os.path.expanduser("~/workspace/inboxpilot")
BASE_LOCAL = "cc9a0cd"
BASE_REMOTE = BASE_LOCAL


def _arg_value(name, default):
    args = sys.argv[1:]
    for i, a in enumerate(args):
        if a.startswith(name + "="):
            return a[len(name) + 1:]
        if a == name and i + 1 < len(args):
            return args[i + 1]
    return default


def state_file_for(branch):
    if branch == DEFAULT_BRANCH:
        return os.path.join(REPO_DIR, ".push-state.json")
    safe = branch.replace("/", "-")
    return os.path.join(REPO_DIR, ".push-state-%s.json" % safe)


VERIFY_FILES = ["README.md", "docs/SUBMISSION.md", "PHASE_5_6_REPORT.md",
                "wrangler.toml", "src/dashboard.ts"]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def api(method, path, body=None):
    url = API + path
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header("Accept", "application/vnd.github+json")
    request.add_header("X-GitHub-Api-Version", "2022-11-28")
    request.add_header("User-Agent", "inboxpilot-branch-push")
    if data is not None:
        request.add_header("Content-Type", "application/json")
    add_surrogate_to_request(request, CONNECTION, allowed_hosts=ALLOWED_HOSTS)
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=60) as resp:
            return resp.status, read_json_response(resp)
    except urllib.error.HTTPError as e:
        try:
            detail = e.read().decode("utf-8", "replace")
        except Exception:
            detail = ""
        raise RuntimeError("GitHub API %s %s -> HTTP %s: %s" % (method, path, e.code, detail))


def git(*args, raw=False):
    out = subprocess.run(["git"] + list(args), cwd=REPO_DIR,
                         capture_output=True, check=True)
    return out.stdout if raw else out.stdout.decode("utf-8", "surrogateescape")


def git_bytes(*args):
    return subprocess.run(["git"] + list(args), cwd=REPO_DIR,
                          capture_output=True, check=True).stdout


def local_blob_sha(content):
    import hashlib
    h = hashlib.sha1()
    h.update(("blob %d\0" % len(content)).encode("ascii"))
    h.update(content)
    return h.hexdigest()


def replay(commits, parent_sha, parent_tree):
    """Replay local commits onto parent_sha/parent_tree. Returns new head."""
    for sha in commits:
        subj = git("log", "-1", "--format=%s", sha).strip()
        print("== commit %s (%s) ==" % (sha[:7], subj))
        meta = git("log", "-1", "--date=iso-strict",
                   "--format=%an%x00%ae%x00%ad%x00%cn%x00%ce%x00%cd",
                   sha).rstrip("\n").split("\x00")
        an, ae, ad, cn, ce, cd = meta
        message = git("log", "-1", "--format=%B", sha)
        diff = git("diff-tree", "--no-commit-id", "-r", sha)
        entries = []
        for line in diff.splitlines():
            if not line.startswith(":"):
                continue
            meta_part, path = line.split("\t", 1)
            parts = meta_part.split()
            oldmode, newmode, oldsha, newsha, status = parts
            if status in ("A", "M"):
                content = git_bytes("show", "%s:%s" % (sha, path))
                local_sha = local_blob_sha(content)
                if local_sha != newsha:
                    raise RuntimeError("local blob sha mismatch for %s" % path)
                body = {"content": base64.b64encode(content).decode("ascii"),
                        "encoding": "base64"}
                _, blob = api("POST", "/repos/%s/%s/git/blobs" % (OWNER, REPO), body)
                if blob["sha"] != newsha:
                    raise RuntimeError("blob sha mismatch for %s: api %s vs local %s"
                                       % (path, blob["sha"], newsha))
                entries.append({"path": path, "mode": newmode,
                                "type": "blob", "sha": newsha})
            elif status == "D":
                entries.append({"path": path, "mode": "100644",
                                "type": "blob", "sha": None})
            else:
                raise RuntimeError("unhandled diff status %s for %s" % (status, path))
        print("  %d changed files, base tree %s" % (len(entries), parent_tree[:7]))
        _, tree = api("POST", "/repos/%s/%s/git/trees" % (OWNER, REPO),
                      {"base_tree": parent_tree, "tree": entries})
        print("  new tree:", tree["sha"])
        _, new_commit = api("POST", "/repos/%s/%s/git/commits" % (OWNER, REPO),
                            {"message": message, "tree": tree["sha"],
                             "parents": [parent_sha],
                             "author": {"name": an, "email": ae, "date": ad},
                             "committer": {"name": cn, "email": ce, "date": cd}})
        print("  new commit:", new_commit["sha"])
        parent_sha = new_commit["sha"]
        parent_tree = tree["sha"]
    return parent_sha, parent_tree


def main():
    global BRANCH, BASE_REF, BASE_LOCAL, BASE_REMOTE
    BRANCH = _arg_value("--branch", DEFAULT_BRANCH)
    BASE_REF = _arg_value("--base-ref", "main")
    BASE_LOCAL = _arg_value("--base-local", "cc9a0cd")
    BASE_REMOTE = _arg_value("--base-remote", BASE_LOCAL)
    STATE_FILE = state_file_for(BRANCH)
    dry_run = "--dry-run" in sys.argv

    print("== read check: repo ==")
    status, repo = api("GET", "/repos/%s/%s" % (OWNER, REPO))
    print("repo:", repo["full_name"], "| private:", repo["private"],
          "| default_branch:", repo["default_branch"])

    print("== read check: remote branches ==")
    status, branches = api("GET", "/repos/%s/%s/branches" % (OWNER, REPO))
    names = {b["name"]: b["commit"]["sha"] for b in branches}
    print("branches:", {k: v[:7] for k, v in names.items()})

    head_local = git("rev-parse", "HEAD").strip()
    incremental = BRANCH in names
    if incremental:
        if not os.path.exists(STATE_FILE):
            raise RuntimeError("branch exists remotely but %s is missing — "
                               "cannot map local commits to the remote head"
                               % STATE_FILE)
        state = json.load(open(STATE_FILE))
        remote_head = names[BRANCH]
        if remote_head != state["remote_head"]:
            raise RuntimeError("remote head moved: %s != recorded %s — abort"
                               % (remote_head, state["remote_head"]))
        since = state["last_pushed_local"]
        commits = git("log", "--reverse", "--format=%H",
                      "%s..HEAD" % since).split()
        print("== incremental push: %d commit(s) after %s ==" % (len(commits), since[:7]))
        for sha in commits:
            print("  %s %s" % (sha[:7], git("log", "-1", "--format=%s", sha).strip()))
        _, base_commit = api("GET", "/repos/%s/%s/git/commits/%s"
                             % (OWNER, REPO, remote_head))
        parent_sha, parent_tree = remote_head, base_commit["tree"]["sha"]
    else:
        status, ref = api("GET", "/repos/%s/%s/git/ref/heads/%s" % (OWNER, REPO, BASE_REF))
        base_sha = ref["object"]["sha"]
        print("%s head:" % BASE_REF, base_sha)
        if not base_sha.startswith(BASE_REMOTE):
            raise RuntimeError("remote %s moved: %s does not start with expected base %s — abort"
                               % (BASE_REF, base_sha, BASE_REMOTE))
        _, base_commit = api("GET", "/repos/%s/%s/git/commits/%s" % (OWNER, REPO, base_sha))
        parent_sha, parent_tree = base_sha, base_commit["tree"]["sha"]
        print("base tree:", parent_tree)
        commits = git("log", "--reverse", "--format=%H",
                      "%s..HEAD" % BASE_LOCAL).split()
        print("== full push: %d commit(s) ==" % len(commits))
        for sha in commits:
            print("  %s %s" % (sha[:7], git("log", "-1", "--format=%s", sha).strip()))

    if not commits:
        print("Nothing new to push — local HEAD already pushed.")
        return 0

    if dry_run:
        print("DRY RUN: no writes performed.")
        return 0

    new_head, _ = replay(commits, parent_sha, parent_tree)

    if incremental:
        print("== update ref heads/%s (fast-forward) ==" % BRANCH)
        _, updated = api("PATCH", "/repos/%s/%s/git/refs/heads/%s" % (OWNER, REPO, BRANCH),
                         {"sha": new_head, "force": False})
        print("ref now:", updated["object"]["sha"])
        if updated["object"]["sha"] != new_head:
            raise RuntimeError("ref update did not land on the new head")
    else:
        print("== create ref heads/%s ==" % BRANCH)
        _, created = api("POST", "/repos/%s/%s/git/refs" % (OWNER, REPO),
                         {"ref": "refs/heads/%s" % BRANCH, "sha": new_head})
        print("ref now:", created["object"]["sha"])
        if created["object"]["sha"] != new_head:
            raise RuntimeError("ref creation did not land on the new head")

    print("== verify ==")
    _, ref2 = api("GET", "/repos/%s/%s/git/ref/heads/%s" % (OWNER, REPO, BRANCH))
    assert ref2["object"]["sha"] == new_head, "ref mismatch after update"
    print("branch head matches:", new_head)
    ok = True
    for path in VERIFY_FILES:
        _, content = api("GET", "/repos/%s/%s/contents/%s?ref=%s"
                         % (OWNER, REPO, path, BRANCH))
        local = git("rev-parse", "HEAD:%s" % path).strip()
        match = content.get("sha") == local
        print("  %s: live %s %s" % (path, content.get("sha"),
                                    "MATCH" if match else "MISMATCH"))
        ok = ok and match
    print("PUSH:", "PASS" if ok else "FAIL — inspect before retrying")
    if ok:
        with open(STATE_FILE, "w") as f:
            json.dump({"last_pushed_local": head_local,
                       "remote_head": new_head,
                       "branch": BRANCH}, f, indent=2)
        print("state saved:", STATE_FILE)
    return 0 if ok else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except RuntimeError as e:
        print("ERROR:", e, file=sys.stderr)
        sys.exit(2)
