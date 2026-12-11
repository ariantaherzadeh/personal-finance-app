/**
 * Blocks a commit or a push that contains a private word: run by the git hooks in .githooks/.
 * The words live in .private-words (git-ignored, one per line, # for comments), so the list itself stays private.
 *   tsx scripts/check-private.mts            checks the staged changes and file names (pre-commit)
 *   tsx scripts/check-private.mts <file>     checks a commit message file (commit-msg)
 *   tsx scripts/check-private.mts --push     checks every commit about to be pushed: their changes, file names and
 *                                            messages (pre-push; git passes the refs on stdin). This catches commits
 *                                            that skipped the commit check, e.g. with --no-verify.
 * With no .private-words file, it passes.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

const root = git("rev-parse", "--show-toplevel").trim();
const listFile = path.join(root, ".private-words");
if (!fs.existsSync(listFile)) process.exit(0);
const words = fs
  .readFileSync(listFile, "utf8")
  .split("\n")
  .map((w) => w.trim())
  .filter((w) => w && !w.startsWith("#"));
if (words.length === 0) process.exit(0);

const escape = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(${words.map(escape).join("|")})(?![\\p{L}\\p{N}])`, "iu");

const found: string[] = [];

/** Scans a diff's file names and added lines. */
function scanDiff(diff: string, where: string) {
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.replace(/^\+\+\+ (b\/)?/, "");
      if (pattern.test(file)) found.push(`${where}file name: ${file}`);
    } else if (line.startsWith("rename to ") && pattern.test(line)) {
      found.push(`${where}file name: ${line.slice(10)}`);
    } else if (line.startsWith("+") && !line.startsWith("+++") && pattern.test(line)) {
      found.push(`${where}${file}: ${line.slice(1).trim().slice(0, 120)}`);
    }
  }
}

const arg = process.argv[2];
const ZERO = /^0+$/;

if (arg === "--push") {
  // stdin: "<local ref> <local sha> <remote ref> <remote sha>" per ref being pushed.
  const lines = fs.readFileSync(0, "utf8").split("\n").filter(Boolean);
  const commits = new Set<string>();
  for (const line of lines) {
    const [, localSha, , remoteSha] = line.split(" ");
    if (!localSha || ZERO.test(localSha)) continue; // deleting a remote branch: nothing to send
    // New branch on the remote: every commit the remote doesn't have yet. Otherwise: what's new since its tip.
    const range = !remoteSha || ZERO.test(remoteSha) ? [localSha, "--not", "--remotes"] : [`${remoteSha}..${localSha}`];
    for (const c of git("rev-list", ...range).split("\n").filter(Boolean)) commits.add(c);
  }
  for (const c of commits) {
    const short = c.slice(0, 7);
    git("log", "-1", "--format=%B", c)
      .split("\n")
      .forEach((line, i) => {
        if (pattern.test(line)) found.push(`commit ${short} message, line ${i + 1}`);
      });
    scanDiff(git("show", "--format=", "-U0", "--no-color", "--find-renames", c), `commit ${short} `);
  }
} else if (arg) {
  fs.readFileSync(arg, "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (!line.startsWith("#") && pattern.test(line)) found.push(`commit message, line ${i + 1}`);
    });
} else {
  scanDiff(git("diff", "--cached", "-U0", "--no-color", "--find-renames", "--diff-filter=ACMR"), "");
}

if (found.length) {
  const what = arg === "--push" ? "Push blocked: a commit being pushed" : "Commit blocked: it";
  console.error(`${what} contains a word from .private-words.`);
  for (const f of found) console.error(`  ${f}`);
  console.error(
    arg === "--push"
      ? "Nothing was sent. Rewrite those commits to take it out (they're only on this computer), then push again."
      : "Take it out (use the fictional household in examples), then commit again.",
  );
  process.exit(1);
}
