#!/usr/bin/env python3
"""Keep private email addresses out of this public repo.

  python3 .github/email-guard.py             check HEAD and every branch and tag, whole history (CI runs this)
  python3 .github/email-guard.py --install   copy this file to .git/hooks/pre-push, once per clone: each push is then checked before it leaves

It fails when a commit author, committer or tagger is not a GitHub noreply address, or when an address outside ALLOWED is in a file, a
file name, a commit or tag message, or a ref name. It looks at every version of every file, so deleting a leaked line does not pass.
It prints where the address is and never the address, because CI logs are public. Not seen: text in the pixels or compressed parts of an
image, and addresses spelled out in words. `git push --no-verify` skips the hook, not CI.
"""
import os, re, shutil, subprocess, sys

# domain: the names allowed there. Written apart so that this file holds no address itself.
ALLOWED = {"github.com": {"git", "noreply"}, "anthropic.com": {"noreply"}}
ALLOWED_DOMAINS = re.compile(r"users\.noreply\.github\.com|(.+\.)?example\.(com|net|org)|.+\.(example|invalid|test)")   # RFC 2606 and noreply

DOMAIN = rb"((?:[A-Za-z0-9-]{%d,63}\.){1,8}[A-Za-z]{2,24})"
AT = rb"(?:@|%40|&#64;)"
ADDRESS = re.compile(rb"([A-Za-z0-9._%+'-]{1,64})" + AT + DOMAIN % 1)
IN_BINARY = re.compile(rb"([A-Za-z0-9._%+'-]{3,64})" + AT + DOMAIN % 3)   # longer parts: random bytes do spell short addresses
IDENTITY = re.compile(rb"^(author|committer|tagger) (.*)<([^<>\n]*)>", re.M)
HOOK = "pre-push"


def git(*args, stdin=None):
    p = subprocess.run(["git", "--no-replace-objects", *args], input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if p.returncode:
        sys.exit("email guard: git %s failed, so nothing was checked: %s" % (args[0], hide(p.stderr.strip())))
    return p.stdout


def hide(text):
    return ADDRESS.sub(b"<address hidden>", text).decode("utf-8", "replace")


def private(data, pattern=ADDRESS):
    """Offsets of the addresses in data that are not allowed."""
    for m in pattern.finditer(data):
        name, domain = (g.decode().lower() for g in m.groups())
        if name not in ALLOWED.get(domain, ()) and not ALLOWED_DOMAINS.fullmatch(domain):
            yield m.start()


def leaks(data):
    return next(private(data), None) is not None   # not any(): an address at offset 0 counts


def noreply(address):
    return re.fullmatch(rb"(?i)[^@\s]+@users\.noreply\.github\.com|noreply@github\.com", address)   # the second is GitHub's own merges


def objects(tips):
    """(sha, type, path, body) of everything reachable from tips."""
    listed = [line.partition(b" ") for line in git("rev-list", "--objects", "--stdin", stdin="\n".join(tips).encode() + b"\n").splitlines()]
    raw, at = git("cat-file", "--batch", stdin=b"".join(sha + b"\n" for sha, _, _ in listed)), 0
    for sha, _, path in listed:
        end = raw.index(b"\n", at)
        got, kind, size = raw[at:end].split(b" ")
        assert got == sha
        yield sha.decode(), kind.decode(), path, raw[end + 1:end + 1 + int(size)]
        at = end + 2 + int(size)


def names_in(tree):
    at = 0
    while at < len(tree):
        end = tree.index(b"\0", at)
        yield tree[at:end].partition(b" ")[2]
        at = end + 21


def check(tips, refs):
    """Returns (findings, counts by object type)."""
    found, seen = [], {"commit": 0, "tag": 0, "blob": 0, "tree": 0}
    for ref in refs:
        if leaks(ref):
            found.append("the name of ref %s" % hide(ref))
    for sha, kind, path, body in objects(tips):
        seen[kind] += 1
        if kind in ("commit", "tag"):
            what = "commit %s" % sha[:10] if kind == "commit" else "tag %s" % hide(re.search(rb"^tag (.*)$", body, re.M).group(1))
            head, _, message = body.partition(b"\n\n")
            for role, name, address in IDENTITY.findall(head):
                if not noreply(address):
                    found.append("%s: its %s is not a GitHub noreply address" % (what, role.decode()))
            if leaks(IDENTITY.sub(rb"\1 \2", head)):
                found.append("%s: an address in its header" % what)
            for n, line in enumerate(message.split(b"\n"), 1):
                if leaks(line):
                    found.append("%s: an address in its message, line %d" % (what, n))
        elif kind == "tree":
            for name in names_in(body):
                if leaks(name):
                    found.append("a file name: %s" % hide(os.path.join(path, name)))
        else:
            binary = b"\0" in body[:8000]
            hits = private(body.replace(b"\0", b""), IN_BINARY) if binary else private(body)
            lines = sorted({0 if binary else body.count(b"\n", 0, at) + 1 for at in hits})
            if lines:
                since = git("log", "-m", "--format=%h", "--find-object=" + sha, "--stdin", stdin="\n".join(tips).encode() + b"\n").split()
                where = "binary file" if binary else "line " + ", ".join(map(str, lines[:10]))
                found.append("file %s, %s%s" % (hide(path) or sha[:10], where, ", since commit " + since[-1].decode() if since else ""))
    return list(dict.fromkeys(found)), seen


def install():
    hooks = os.path.abspath(git("rev-parse", "--git-path", "hooks").decode().strip())
    common = os.path.abspath(git("rev-parse", "--git-common-dir").decode().strip())
    hook = os.path.join(hooks, HOOK)
    if os.path.commonpath([os.path.realpath(hooks), os.path.realpath(common)]) != os.path.realpath(common):
        sys.exit("email guard: core.hooksPath points outside this clone (%s); not installed" % hooks)
    if os.path.lexists(hook):
        with open(hook, "rb") as f:
            if b"email guard" not in f.read():
                sys.exit("email guard: %s is another hook; not replaced. Call this script from it, with the same stdin and named %s." % (hook, HOOK))
    os.makedirs(hooks, exist_ok=True)
    shutil.copyfile(os.path.abspath(__file__), hook)
    os.chmod(hook, 0o755)
    print("email guard: installed at %s. Run this again when .github/email-guard.py changes." % hook)
    mine = subprocess.run(["git", "config", "user.email"], stdout=subprocess.PIPE).stdout.strip()
    if not noreply(mine):
        print("email guard: this clone would commit with a private address. Set yours (github.com/settings/emails):\n"
              "  git config user.email '<id>+<login>@users.noreply.github.com'")


def main():
    pushing = os.path.basename(sys.argv[0]) == HOOK
    if not pushing and sys.argv[1:] == ["--install"]:
        return install()
    if not pushing and sys.argv[1:]:
        sys.exit(__doc__)
    if git("rev-parse", "--is-shallow-repository").strip() != b"false":
        sys.exit("email guard: this clone is shallow, so its history cannot be checked. Run: git fetch --unshallow --tags")
    if pushing:
        # stdin: <local ref> <local sha> <remote ref> <remote sha>, one line per ref; an all-zero local sha deletes the remote ref
        pushed = [line.split() for line in sys.stdin.buffer.read().splitlines()]
        pushed = [p for p in pushed if p[1].strip(b"0")]
        if not pushed:
            return
        tips, refs = [p[1].decode() for p in pushed], [p[2] for p in pushed]
        source = os.path.join(git("rev-parse", "--show-toplevel").decode().strip(), ".github", "email-guard.py")
        if os.path.exists(source) and open(source, "rb").read() != open(__file__, "rb").read():
            print("email guard: this hook differs from .github/email-guard.py; update it with: python3 .github/email-guard.py --install", file=sys.stderr)
    else:
        rows = [r.split(b" ") for r in git("for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags", "refs/remotes").splitlines()]
        tips = [git("rev-parse", "HEAD").decode().strip()] + [r[0].decode() for r in rows]
        refs = [r[1] for r in rows]
    found, seen = check(tips, refs)
    counts = "%d commits, %d annotated tags, %d file versions" % (seen["commit"], seen["tag"], seen["blob"])
    if not found:
        print("email guard: ok (%s)" % counts, file=sys.stderr if pushing else sys.stdout)
        return
    print("email guard: FAILED, %d private address(es) in %s:" % (len(found), counts), file=sys.stderr)
    for f in found[:50]:
        print("  " + f, file=sys.stderr)
    if len(found) > 50:
        print("  and %d more" % (len(found) - 50), file=sys.stderr)
    print("Nothing was pushed. Fix the commit or tag itself (amend, rebase, or delete and re-create the tag), then push again." if pushing else
          "If this is already on GitHub, treat the address as public: rewrite the commit or tag, force-push it, and re-create the tag.", file=sys.stderr)
    sys.exit(1)


if __name__ == "__main__":
    main()
