/**
 * Blocks a commit that contains a private word: run by the git hooks in .githooks/.
 * The words live in .private-words (git-ignored, one per line, # for comments), so the list itself stays private.
 *   tsx scripts/check-private.mts            checks the staged changes and file names
 *   tsx scripts/check-private.mts <file>     checks a commit message file
 * With no .private-words file, it passes.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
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

const messageFile = process.argv[2];
const found: string[] = [];
if (messageFile) {
  fs.readFileSync(messageFile, "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (!line.startsWith("#") && pattern.test(line)) found.push(`commit message, line ${i + 1}`);
    });
} else {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  for (const name of git("diff", "--cached", "--name-only", "--diff-filter=ACMR").split("\n").filter(Boolean)) {
    if (pattern.test(name)) found.push(`file name: ${name}`);
  }
  let file = "";
  for (const line of git("diff", "--cached", "-U0", "--no-color", "--diff-filter=ACMR").split("\n")) {
    if (line.startsWith("+++ ")) file = line.replace(/^\+\+\+ (b\/)?/, "");
    else if (line.startsWith("+") && pattern.test(line)) found.push(`${file}: ${line.slice(1).trim().slice(0, 120)}`);
  }
}

if (found.length) {
  console.error("Commit blocked: it contains a word from .private-words.");
  for (const f of found) console.error(`  ${f}`);
  console.error("Take it out (use the fictional household in examples), then commit again.");
  process.exit(1);
}
