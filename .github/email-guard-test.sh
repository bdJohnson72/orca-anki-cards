#!/usr/bin/env bash
# Plants private addresses in throwaway repos and checks that .github/email-guard.py refuses each one, without printing it.
# Touches nothing outside a temp folder. CI runs it before the real check, so a guard that has stopped looking fails the run.
set -euo pipefail
guard="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/email-guard.py"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
unset GIT_DIR GIT_WORK_TREE GIT_AUTHOR_EMAIL GIT_COMMITTER_EMAIL
bad="planted.person""@""planted-mail.com"   # in pieces, so the guard does not find it in this file
good="1+someone""@""users.noreply.github.com"
failed=0

fresh() {   # a clean repo in $tmp/repo, with every kind of allowed address, and a bare remote beside it
  rm -rf "$tmp/repo" "$tmp/remote.git" "$tmp/shallow"
  git init -q --bare -b main "$tmp/remote.git"
  git init -q -b main "$tmp/repo"
  cd "$tmp/repo"
  git config user.name Someone
  git config user.email "$good"
  git remote add origin "$tmp/remote.git"
  printf '%s\n' "dev""@""example.com" "git""@""github.com:owner/repo.git" > README.md
  git add . && git commit -qm "First" -m "Co-Authored-By: Claude <noreply""@""anthropic.com>"
  git tag -am "First release" v1
}

expect() {   # expect <pass|fail> <name> <text the output must have> <command...>
  local want="$1" name="$2" text="$3" got=pass out
  shift 3
  out=$("$@" 2>&1) || got=fail
  if [ "$got" != "$want" ] || [[ "$out" != *"$text"* ]] || [[ "$out" == *planted-mail* ]]; then
    failed=1
    echo "NOT OK  $name: wanted $want with '$text', got $got:"
    printf '%s\n' "${out//planted-mail/<PRINTED>}" | sed 's/^/          /'
  else
    echo "ok      $name: $want, as it must"
    printf '%s\n' "$out" | { grep -F -- "$text" || true; } | head -1 | sed 's/^ */          /'
  fi
}
scan() { python3 "$guard"; }

fresh; expect pass "clean repo" "ok (1 commits, 1 annotated tags, 1 file versions)" scan

fresh; git commit -q --allow-empty -m x --author "Someone <$bad>"
expect fail "commit author" "its author is not" scan
fresh; GIT_COMMITTER_EMAIL=$bad git commit -q --allow-empty -m x
expect fail "committer" "its committer is not" scan
fresh; GIT_COMMITTER_EMAIL=$bad git tag -am "Release" v2
expect fail "tagger" "tag v2: its tagger is not" scan
fresh; git commit -q --allow-empty -m "Subject" -m "Thanks to $bad"
expect fail "commit message" "in its message, line 3" scan
fresh; git commit -q --allow-empty -m "$bad said so"
expect fail "commit message that starts with the address" "in its message, line 1" scan
fresh; git tag -am "Thanks to $bad" v2
expect fail "tag message" "tag v2: an address in its message" scan
fresh; printf 'one\nmail %s now\n' "$bad" > notes.md; git add . && git commit -qm x
expect fail "address in a file" "file notes.md, line 2, since commit" scan
git rm -q notes.md && git commit -qm "Remove it"
expect fail "address in a file deleted since" "file notes.md, line 2, since commit" scan
fresh; git checkout -qb side; echo "$bad" > notes.md; git add . && git commit -qm x; git checkout -q main
expect fail "address on another branch" "file notes.md, line 1" scan
fresh; printf '\0\1\2Author\0%s\0\3' "$bad" > shot.png; git add . && git commit -qm x
expect fail "address in a binary file" "file shot.png, binary file" scan
fresh; echo hi > "$bad.txt"; git add . && git commit -qm x
expect fail "address in a file name" "a file name: <address hidden>" scan
fresh; git commit -q --allow-empty -m two; git push -q origin main; git clone -q --depth 1 "file://$tmp/remote.git" "$tmp/shallow"; cd "$tmp/shallow"
expect fail "shallow clone" "is shallow" scan

fresh; python3 "$guard" --install > /dev/null
expect pass "pre-push: clean branch and tag" "email guard: ok" git push origin main v1
GIT_COMMITTER_EMAIL=$bad git tag -am "Release" v2
expect fail "pre-push: planted tag" "tag v2: its tagger is not" git push origin v2
[ -z "$(git ls-remote origin refs/tags/v2)" ] || { failed=1; echo "NOT OK  the planted tag reached the remote"; }
git commit -q --allow-empty -m three
expect pass "pre-push: a clean branch, with the planted tag left at home" "email guard: ok" git push origin main
expect pass "pre-push: deleting a remote tag" "" git push origin :refs/tags/v1

if [ $failed != 0 ]; then echo "email guard self-test: FAILED"; exit 1; fi
echo "email guard self-test: passed"
