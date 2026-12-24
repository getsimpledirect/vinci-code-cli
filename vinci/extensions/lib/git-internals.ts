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
// Leading words that run the next word as the command, with the options of each that take a value.
const PREFIX_WORDS = new Map<string, readonly string[]>([
  ["sudo", ["-u", "-g", "-h", "-p", "-C", "-D", "-T"]],
  ["env", ["-u", "-C"]],
  ["timeout", ["-k", "-s"]],
  ["gtimeout", ["-k", "-s"]],
  ["nice", ["-n"]],
  ["stdbuf", ["-i", "-o", "-e"]],
  ["exec", ["-a"]],
  ["command", []],
  ["builtin", []],
  ["nohup", []],
  ["time", []],
]);
// Shell words that may stand before a command: `if x; then rm …`, `! rm …`, `{ rm …; }`.
const KEYWORDS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "}"]);
const ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/;

/** True when one path component is `.git`, or a glob that `.git` matches. Any letter case: a Mac disk ignores it. */
function isGitComponent(component: string): boolean {
  const name = component.toLowerCase();
  if (name === ".git") return true;
  // A glob matches a name that starts with a dot only when the dot is written out.
  if (!name.startsWith(".") || !/[*?[]/.test(name)) return false;
  const source = name
    .replace(/[.+^${}()|\\]/g, "\\$&")
    .replace(/\[!/g, "[^")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  try {
    return new RegExp(`^${source}$`).test(".git");
  } catch {
    return false; // an unclosed `[` is a plain character to the shell
  }
}

/** A path inside a `.git` directory, or `.git` itself (not `.github`, `.gitignore`). */
function isGitPath(path: string): boolean {
  return path.split("/").some(isGitComponent);
}

/** `path` seen from `cwd`, with `.` and `..` resolved. Both are text only; nothing is read from disk. */
function resolveFrom(cwd: string, path: string): string {
  const out: string[] = [];
  const full = /^[/~]/.test(path) ? path : `${cwd}/${path}`;
  for (const part of full.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && out.length > 0 && out.at(-1) !== "..") out.pop();
    else out.push(part);
  }
  return `${full.startsWith("/") ? "/" : ""}${out.join("/")}`;
}

/** The end of a `$(` that starts at `start` (index of its first inner character); the text's end if unclosed. */
function substitutionEnd(text: string, start: number): number {
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i;
  }
  return text.length;
}

/**
 * Split at unquoted `&&`, `||`, `;`, `|`, `&`, backticks and newlines; each part is one simple command.
 * An unquoted `(` or `)` is a part of its own, so a `cd` inside a subshell ends with it. A `$(…)` or
 * backtick command inside double quotes runs too: its parts come before the command that holds it.
 */
function segments(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  const cut = () => {
    parts.push(current);
    current = "";
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'" && i + 1 < command.length) {
      i++;
      if (command[i] !== "\n") current += ch + command[i]; // backslash-newline only joins two lines
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ((ch === "$" && command[i + 1] === "(") || ch === "`")) {
        const start = ch === "`" ? i + 1 : i + 2;
        const close = ch === "`" ? command.indexOf("`", start) : substitutionEnd(command, start);
        const end = close < 0 ? command.length : close;
        parts.push("(", ...segments(command.slice(start, end)), ")");
        i = end;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    if (ch === "(" || ch === ")") {
      cut();
      parts.push(ch);
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "`" || (ch === "&" && command[i - 1] !== ">" && command[i + 1] !== ">")) {
      cut();
      continue;
    }
    current += ch;
  }
  cut();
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
    if (ch === "\\" && quote !== "'" && i + 1 < segment.length) {
      // `\rm` is `rm`. Inside double quotes only these four are escapes; elsewhere the backslash stays.
      const next = segment[++i];
      current += quote && !/["\\$`]/.test(next) ? ch + next : next;
      inWord = true;
      continue;
    }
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

/** Drops what stands before the command itself: shell keywords, `X=1`, and `sudo`, `timeout 5` and the like. */
function dropPrefixes(input: string[]): string[] {
  const w = [...input];
  while (w.length) {
    if (KEYWORDS.has(w[0]) || ASSIGNMENT.test(w[0])) {
      w.shift();
      continue;
    }
    const name = w[0].split("/").pop() ?? "";
    const valued = PREFIX_WORDS.get(name);
    if (!valued) break;
    w.shift();
    while (w[0]?.startsWith("-")) {
      const option = w.shift() as string;
      if (name === "command" && /^-[vV]$/.test(option)) return []; // only looks the command up
      if (valued.includes(option)) w.shift();
    }
    if (name === "timeout" || name === "gtimeout") w.shift(); // the duration
  }
  return w;
}

/**
 * What the command writes inside `.git`, in plain words, or null when it writes nothing there.
 * `cd .git` (or a path under it) makes the later relative operands count as inside `.git`.
 * It reads the command text only: a script, another program or a variable set elsewhere is not seen.
 */
export function gitInternalsWrite(command: string): string | null {
  return check(command, true);
}

function check(command: string, nested: boolean): string | null {
  let cwd = ".";
  const outer: string[] = [];
  const variables = new Map<string, string>();
  const expand = (word: string) => word.replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a, b) => variables.get(a ?? b) ?? all);
  const inside = (path: string) => isGitPath(path) || isGitPath(resolveFrom(cwd, path));
  for (const segment of segments(command)) {
    if (segment === "(") {
      outer.push(cwd);
      continue;
    }
    if (segment === ")") {
      cwd = outer.pop() ?? cwd;
      continue;
    }
    let w = words(segment).map(expand);
    // Redirect targets: `> .git/index`, `>> .git/HEAD`. `>&2` and `/dev/null` are not files here.
    for (let i = 0; i < w.length - 1; i++) {
      if (/^(?:\d|&)?>[>|]?$/.test(w[i]) && !/^&/.test(w[i + 1]) && inside(w[i + 1])) return "write into the .git folder";
    }
    w = w.filter((word, i) => !/^(?:\d|&)?>[>|]?$/.test(word) && !(i > 0 && /^(?:\d|&)?>[>|]?$/.test(w[i - 1])));
    // `D=.git; rm $D/index` and `for f in .git/index; do rm $f; done`: remember the value for later parts.
    const assigned = w[0] === "export" ? w.slice(1) : w;
    if (assigned.length > 0 && assigned.every((word) => ASSIGNMENT.test(word))) {
      for (const word of assigned) {
        const [, key, value] = ASSIGNMENT.exec(word) as RegExpExecArray;
        variables.set(key, value.slice(0, 4096)); // `D=$D$D`, many times, must not grow without end
      }
      continue;
    }
    if (w[0] === "for" && w[2] === "in") {
      variables.set(w[1], w.slice(3).find(inside) ?? w[3] ?? "");
      continue;
    }
    w = dropPrefixes(w);
    if (!w.length) continue;
    const name = (w[0].split("/").pop() ?? "").toLowerCase();
    const args = w.slice(1);
    // `rsync --exclude .git`: that word names what to leave out, not where to write.
    const operands = args.filter(
      (arg, i) => !arg.startsWith("-") && !(name === "rsync" && /^(?:--(?:exclude|include|filter|exclude-from|include-from|files-from|rsh)|-[ef])$/.test(args[i - 1] ?? "")),
    );
    if ((SHELLS.has(name) || name === "eval") && nested) {
      // `bash -c 'rm .git/index'`, `eval '…'`: the string is a command line of its own; one level only.
      const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
      const script = name === "eval" ? args.join(" ") : flag >= 0 ? args[flag + 1] : undefined;
      const found = script ? check(script, false) : null;
      if (found) return found;
      continue;
    }
    if (name === "cd" || name === "pushd") {
      const target = operands[0];
      cwd = target === undefined ? (args.length ? "." : "~") : resolveFrom(cwd, target);
      continue;
    }
    if (name === "popd") {
      cwd = ".";
      continue;
    }
    if (name === "git") {
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) i += GIT_VALUE_GLOBALS.has(args[i]) ? 2 : 1;
      const sub = args[i]?.toLowerCase() ?? "";
      if (INTERNAL_GIT_SUBCOMMANDS.has(sub)) return `rewrite git's index (git ${sub})`;
      continue;
    }
    if (name === "rm" || name === "rmdir" || name === "unlink" || name === "shred" || name === "truncate") {
      if (operands.some(inside)) return name === "truncate" ? "truncate a file in the .git folder" : "delete a file in the .git folder";
    } else if (name === "mv") {
      if (args.some((arg) => inside(arg.replace(/^--target-directory=/, "")))) return "move a file in or out of the .git folder";
    } else if (name === "cp" || name === "ln" || name === "install" || name === "rsync") {
      // Only the destination is written: copying .git/index out is a read.
      const long = args.find((arg) => arg.startsWith("--target-directory="))?.slice("--target-directory=".length);
      const short = name !== "rsync" && args.includes("-t") ? args[args.indexOf("-t") + 1] : undefined;
      const target = long ?? short ?? (operands.length > 1 ? operands.at(-1) : undefined);
      if (target && inside(target)) return "copy over a file in the .git folder";
    } else if (name === "dd") {
      if (args.some((arg) => arg.startsWith("of=") && inside(arg.slice(3)))) return "write into the .git folder";
    } else if (name === "tee") {
      if (operands.some(inside)) return "write into the .git folder";
    } else if (name === "sed" || name === "perl") {
      if (args.some((arg) => /^-(?:[a-z]*i|-in-place)/.test(arg)) && operands.some(inside)) return "edit a file in the .git folder in place";
    }
  }
  return null;
}
