// CLI-114 (#356 follow-up): a shell command that writes git's internal files directly. Such a write
// (rebuilding the index with read-tree, moving .git/index aside) reaches the same effect as a
// declined `rm .git/index`, so the guard asks first. Everyday git (add, commit, checkout, switch,
// branch, stash, reset, pull, fetch, status, log, diff) and reads of .git/* are not matched.

// The git plumbing that rewrites the index or the work tree from it.
const INTERNAL_GIT_SUBCOMMANDS = new Set(["read-tree", "update-index", "checkout-index"]);
// git globals that take a value as the next word.
const GIT_VALUE_GLOBALS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
// Shells whose -c string is checked once more, one level deep.
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
// Leading words that run the next word as the command.
const PREFIX_WORDS = new Set(["sudo", "command", "env", "nohup", "time", "exec"]);

/** A path inside a `.git` directory, or `.git` itself (not `.github`, `.gitignore`). */
function isGitPath(path: string): boolean {
  return /(?:^|\/)\.git(?:\/|$)/.test(path);
}

/** Split at unquoted `&&`, `||`, `;`, `|`, `&` and newlines; each part is one simple command. */
function segments(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) current += ch + command[++i];
      current += quote === null ? ch : ch === "\\" ? "" : ch;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    if (ch === ";" || ch === "\n" || ch === "|" || (ch === "&" && command[i - 1] !== ">" && command[i + 1] !== ">")) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** Words of one simple command with quotes removed; redirect operators are split off as their own words. */
function words(segment: string): string[] {
  const out: string[] = [];
  let current = "";
  let inWord = false;
  let quote: string | null = null;
  const flush = () => {
    if (inWord) out.push(current);
    current = "";
    inWord = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (/\s/.test(ch)) flush();
    else if (ch === ">") {
      // `>`, `>>`, `2>`, `&>`, `>|`: the operator is one word, its target the next.
      const fd = /^(?:\d|&)$/.test(current) ? current : "";
      if (!fd) flush();
      else current = "";
      let op = `${fd}>`;
      while (segment[i + 1] === ">" || segment[i + 1] === "|") op += segment[++i];
      out.push(op);
      inWord = false;
    } else {
      current += ch;
      inWord = true;
    }
  }
  flush();
  return out;
}

/**
 * What the command writes inside `.git`, in plain words, or null when it writes nothing there.
 * `cd .git` (or a path under it) makes the later relative operands count as inside `.git`.
 */
export function gitInternalsWrite(command: string): string | null {
  return check(command, true);
}

function check(command: string, nested: boolean): string | null {
  let inGitDir = false;
  for (const segment of segments(command)) {
    let w = words(segment);
    // Redirect targets: `> .git/index`, `>> .git/HEAD`. `>&2` and `/dev/null` are not files here.
    for (let i = 0; i < w.length - 1; i++) {
      if (/^(?:\d|&)?>[>|]?$/.test(w[i]) && !/^&/.test(w[i + 1]) && (isGitPath(w[i + 1]) || (inGitDir && !w[i + 1].startsWith("/"))))
        return "write into the .git folder";
    }
    w = w.filter((word, i) => !/^(?:\d|&)?>[>|]?$/.test(word) && !(i > 0 && /^(?:\d|&)?>[>|]?$/.test(w[i - 1])));
    while (w.length && (PREFIX_WORDS.has(w[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w.shift();
    if (!w.length) continue;
    const name = w[0].split("/").pop() ?? "";
    const args = w.slice(1);
    const operands = args.filter((arg) => !arg.startsWith("-"));
    const inside = (path: string) => isGitPath(path) || (inGitDir && !path.startsWith("/") && !path.startsWith("~"));
    if (SHELLS.has(name) && nested) {
      // `bash -c 'rm .git/index'`: the -c string is a command line of its own; one level only.
      const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
      const script = flag >= 0 ? args[flag + 1] : undefined;
      const found = script ? check(script, false) : null;
      if (found) return found;
      continue;
    }
    if (name === "cd" || name === "pushd") {
      inGitDir = operands.length > 0 && isGitPath(operands[0]) ? true : operands[0]?.startsWith("..") ? inGitDir : false;
      continue;
    }
    if (name === "git") {
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) i += GIT_VALUE_GLOBALS.has(args[i]) ? 2 : 1;
      const sub = args[i]?.toLowerCase() ?? "";
      if (INTERNAL_GIT_SUBCOMMANDS.has(sub)) return `rewrite git's index (git ${sub})`;
      continue;
    }
    if (name === "rm" || name === "unlink" || name === "truncate") {
      if (operands.some(inside)) return name === "truncate" ? "truncate a file in the .git folder" : "delete a file in the .git folder";
    } else if (name === "mv") {
      if (operands.some(inside)) return "move a file in or out of the .git folder";
    } else if (name === "cp") {
      // Only the destination is written: copying .git/index out is a read.
      const target = args.includes("-t") ? args[args.indexOf("-t") + 1] : operands.at(-1);
      if (operands.length > 1 && target && inside(target)) return "copy over a file in the .git folder";
    } else if (name === "tee") {
      if (operands.some(inside)) return "write into the .git folder";
    } else if (name === "sed" || name === "perl") {
      if (args.some((arg) => /^-(?:[a-z]*i|-in-place)/.test(arg)) && operands.some(inside)) return "edit a file in the .git folder in place";
    }
  }
  return null;
}
