// CLI-114 (#356 follow-up): a shell command that may write git's internal files. Such a write
// (rebuilding the index with read-tree, moving .git/index aside) reaches the same effect as a
// declined `rm .git/index`, so the guard asks first.
//
// Fail closed on what is VISIBLE, not a blocklist of writers:
// - git's index plumbing (read-tree, update-index, checkout-index, also git-read-tree…) anywhere in
//   the text asks, behind any wrapper, eval, xargs, find -exec or `| sh`;
// - a part of the command that names a path inside a .git directory (or GIT_DIR / GIT_INDEX_FILE /
//   --git-dir, or a variable set to such a path earlier in the same command, or input piped from a
//   part that names one) asks unless it is a known reader.
// Exclusions (--exclude=.git, find -path ./.git -prune -o …), commit messages and heredoc bodies are
// not paths to write. Everyday git (add, commit, checkout, switch, branch, stash, reset, pull, fetch,
// status, log, diff) names no .git path.
// Known limits: script files, hidden or encoded paths, variables set by an earlier command, and
// commands run on another host (ssh h git read-tree).

// Plumbing words, after unquoting: `git [option words] read-tree`, or the dashed `git-read-tree`.
const PLUMBING =
  /\bgit\b(?:[ \t]+[^\s;&|()]+)*?[ \t]+(read-tree|update-index|checkout-index)\b|\bgit-(read-tree|update-index|checkout-index)\b/i;
// `.git` as a whole path component (not .github, .gitignore, my.git), also inside a script string.
const GIT_PATH = /(?:^|[^\w.-])\.git(?![\w-])/i;
// Ways to aim at the git dir or index without writing ".git".
const INDIRECT = /\bGIT_(?:DIR|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY)\b|--(?:absolute-)?git-dir\b|--git-(?:common-dir|path)\b/i;
const GIT_ENV = /^(?:GIT_DIR|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY)=/;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const INTERPRETERS = new Set(["python", "python3", "node", "perl", "ruby", "osascript"]);
// Leading words that run the next word as the command. A wrapped command is never a known reader.
const WRAPPERS = new Set(["sudo", "command", "builtin", "exec", "env", "nohup", "time", "nice", "timeout", "stdbuf", "ionice", "setsid", "doas"]);
const READERS = new Set([
  "cat", "ls", "head", "tail", "wc", "stat", "file", "xxd", "od", "hexdump", "grep", "egrep", "fgrep", "rg",
  "echo", "printf", "pwd", "cd", "pushd", "popd", "true", "test", "[", "diff", "cmp", "shasum", "sha1sum", "md5", "md5sum",
]);
const GIT_READERS = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "cat-file", "blame", "grep", "describe",
  "shortlog", "show-ref", "for-each-ref", "count-objects", "fsck", "version", "help",
]);
const FIND_WRITES = /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/i;
const FIND_PATTERNS = new Set(["-path", "-ipath", "-name", "-iname", "-wholename", "-iwholename", "-regex", "-iregex"]);
// rsync options whose VALUE is the next word (or attached with `=`); none of them is the destination.
const RSYNC_VALUE = /^--(?:rsh|exclude|include|filter|exclude-from|include-from|files-from|log-file|backup-dir|temp-dir|partial-dir|link-dest|copy-dest|compare-dest|chmod|chown|usermap|groupmap|out-format|suffix|timeout|bwlimit|port|password-file|rsync-path)$/;

type Part = { words: string[]; piped: boolean };

/** Find the end of a `$(…)` starting after its `(`: the index of the matching `)`. */
function closeParen(text: string, from: number): number {
  let depth = 1;
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"') i++;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "\\") i++;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return text.length;
}

/**
 * Split at unquoted ; & | newline and ( ) into simple commands of unquoted words. Command
 * substitutions stay inside their word (so a .git they name is visible) and are also returned to be
 * checked on their own. Heredoc bodies are data and are skipped.
 */
function parse(command: string): { parts: Part[]; inner: string[] } {
  const parts: Part[] = [];
  const inner: string[] = [];
  // A heredoc fed to a shell or interpreter is a script, not data: its body is checked too.
  const heredocs: Array<{ delim: string; strip: boolean; script: boolean }> = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  let piped = false;
  const endWord = () => {
    if (inWord && word !== "{" && word !== "}") words.push(word);
    word = "";
    inWord = false;
  };
  const endPart = (pipe: boolean) => {
    endWord();
    if (words.length) parts.push({ words, piped });
    words = [];
    piped = pipe;
  };
  const text = command.replace(/\\\r?\n/g, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if ((ch === "$" && text[i + 1] === "(") || ch === "`") {
      const end = ch === "`" ? text.indexOf("`", i + 1) : closeParen(text, i + 2);
      const stop = end < 0 ? text.length : end;
      const body = text.slice(ch === "`" ? i + 1 : i + 2, stop);
      inner.push(body);
      word += `$(${body})`;
      inWord = true;
      i = stop;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < text.length) word += text[++i];
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && i + 1 < text.length) {
      word += text[++i];
      inWord = true;
    } else if (ch === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
      // Heredoc: remember the delimiter; its body (after this line) is skipped.
      endWord();
      i += 2;
      const strip = text[i] === "-";
      if (strip) i++;
      while (text[i] === " " || text[i] === "\t") i++;
      let delim = "";
      while (i < text.length && !/[\s;&|<>()]/.test(text[i])) {
        if (text[i] !== "'" && text[i] !== '"' && text[i] !== "\\") delim += text[i];
        i++;
      }
      i--;
      const owner = nameOf(stripPrefix(words));
      heredocs.push({ delim, strip, script: SHELLS.has(owner) || INTERPRETERS.has(owner) });
    } else if (ch === "<") {
      endWord();
      let op = "<";
      while (text[i + 1] === "<") op += text[++i];
      words.push(op);
    } else if (ch === "&" && text[i + 1] === ">") {
      word += ch; // `&>file`: a redirect, not a background separator
      inWord = true;
    } else if (ch === "\n" && heredocs.length) {
      endPart(false);
      // Skip each pending heredoc body, line by line, up to its delimiter line.
      let at = i + 1;
      for (const { delim, strip, script } of heredocs.splice(0)) {
        const start = at;
        while (at < text.length) {
          const nl = text.indexOf("\n", at);
          const line = text.slice(at, nl < 0 ? text.length : nl);
          at = nl < 0 ? text.length : nl + 1;
          if ((strip ? line.replace(/^\t+/, "") : line) === delim) break;
        }
        if (script) inner.push(text.slice(start, at));
      }
      i = at - 1;
    } else if (/[;&|\n()]/.test(ch)) {
      const pipe = ch === "|" && text[i + 1] !== "|" && text[i - 1] !== "|";
      endPart(pipe);
    } else if (/\s/.test(ch)) endWord();
    else if (ch === ">") {
      // `>`, `>>`, `2>`, `&>`: the operator is its own word, the target the next.
      const fd = /^(?:\d|&)$/.test(word) ? word : "";
      if (!fd) endWord();
      word = "";
      let op = `${fd}>`;
      while (text[i + 1] === ">" || text[i + 1] === "|") op += text[++i];
      words.push(op);
      // `>&2`, `2>&1`, `>&-`: duplicating a descriptor names no file.
      if (text[i + 1] === "&") {
        i++;
        while (/[\d-]/.test(text[i + 1] ?? "")) i++;
        words.push("&");
      }
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  endPart(false);
  return { parts, inner };
}

const isRedirect = (word: string) => /^(?:(?:\d|&)?>[>|]?|<+)$/.test(word);

/** The command name and arguments after env assignments and wrappers. */
function stripPrefix(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) i++;
    else if (WRAPPERS.has(word.toLowerCase())) {
      const name = word.toLowerCase();
      i++;
      while (i < words.length && words[i].startsWith("-")) i += /^-[nucgpCksS]$/.test(words[i]) || words[i] === "-o" ? 2 : 1;
      if (name === "timeout") while (/^\d/.test(words[i] ?? "")) i++;
    } else break;
  }
  return words.slice(i);
}

const nameOf = (args: string[]) => (args[0]?.split("/").pop() ?? "").toLowerCase();

/** The words that name paths: exclusion values, commit messages and option names are dropped. */
function pathWords(words: string[]): string[] {
  const out: string[] = [];
  const name = nameOf(stripPrefix(words));
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (/^--(?:exclude(?:-dir|-from)?|message)=/.test(word)) continue;
    if (/^--exclude(?:-dir|-from)?$/.test(word)) {
      i++;
      continue;
    }
    if (name === "git") {
      // `-m msg`, `-am msg`, `-sm msg`, `--message msg`, `-F file`: a message, not a path.
      if (/^-[A-Za-z]*m$/.test(word) || /^(?:--message|-F|--file)$/.test(word)) {
        i++;
        continue;
      }
      if (/^-[A-Za-z]*m./.test(word)) continue;
    }
    if (name === "find" && FIND_PATTERNS.has(word.toLowerCase())) {
      // A negated pattern, or one pruned with an -o branch after it, excludes; any other targets.
      const negated = words[i - 1] === "!" || words[i - 1] === "-not";
      const pruned = words[i + 2] === "-prune" && words[i + 3] === "-o";
      if (!negated && !pruned) out.push(words[i + 1] ?? "");
      i++;
      continue;
    }
    out.push(word);
    // An option's attached value is a path too: `-t.git`, `--target-directory=.git`, `of=.git/x`.
    if (word.startsWith("-")) out.push(word.replace(/^--?[A-Za-z][\w-]*?=|^-[A-Za-z]+/, ""));
  }
  return out;
}

const mentionsGit = (word: string) => GIT_PATH.test(word) || INDIRECT.test(word);

/** cp / mv / install / ln: the destination (the -t value, or the last operand); null when unclear. */
function copyDestination(rest: string[]): string | null {
  const operands: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--") {
      operands.push(...rest.slice(i + 1));
      break;
    }
    if (arg.startsWith("--target-directory=")) return arg.slice("--target-directory=".length);
    if (arg === "--target-directory") return rest[i + 1] ?? null;
    const cluster = /^-([A-Za-z]*?)t(.*)$/.exec(arg);
    if (cluster && !arg.startsWith("--")) return cluster[2] || (rest[i + 1] ?? null);
    if (!arg.startsWith("-")) operands.push(arg);
  }
  return operands.length > 1 ? (operands.at(-1) ?? null) : null;
}

/** rsync: the destination, skipping option values; null when unclear. */
function rsyncDestination(rest: string[]): string | null {
  const operands: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (RSYNC_VALUE.test(arg) || /^-[A-Za-z]*[ef]$/.test(arg)) i++;
    else if (!arg.startsWith("-")) operands.push(arg);
  }
  return operands.length > 1 ? (operands.at(-1) ?? null) : null;
}

/** True when this simple command only reads. */
function isReader(words: string[]): boolean {
  for (let i = 0; i < words.length - 1; i++) if (/>/.test(words[i]) && isRedirect(words[i]) && mentionsGit(words[i + 1])) return false;
  const plain = words.filter((word, i) => !isRedirect(word) && !(i > 0 && isRedirect(words[i - 1])));
  const args = stripPrefix(plain);
  if (!args.length) return true; // only assignments (D=.git): the part that USES it decides
  if (plain.some((word, i) => i < plain.length - args.length && WRAPPERS.has(word.toLowerCase()))) return false; // wrapped
  const name = nameOf(args);
  const rest = args.slice(1);
  if (READERS.has(name)) return true;
  if (name === "find") return !rest.some((arg) => FIND_WRITES.test(arg));
  if (name === "git") {
    let i = 0;
    while (i < rest.length && rest[i].startsWith("-")) i += rest[i] === "-C" || rest[i] === "-c" ? 2 : 1;
    // `git --version`, `git --help`: no subcommand runs.
    if (i >= rest.length) return true;
    const sub = rest[i].toLowerCase();
    const more = rest.slice(i + 1);
    if (sub === "stash") return more[0] === "list" || more[0] === "show";
    if (sub === "branch" || sub === "tag" || sub === "remote")
      return more.every((arg) => /^(?:-[avrl]|-vv|--list|--show-current|--verbose|--all|--remotes)$/.test(arg));
    return GIT_READERS.has(sub);
  }
  // Copying OUT of .git reads it; the destination must be known and outside .git.
  if (name === "cp") {
    const target = copyDestination(rest);
    return target !== null && !mentionsGit(target) && !mentionsGit(target.replace(/^-[A-Za-z]*t/, ""));
  }
  if (name === "rsync") {
    if (rest.includes("--remove-source-files")) return false;
    const target = rsyncDestination(rest);
    return target !== null && !mentionsGit(target);
  }
  return false;
}

/** What the command may write inside `.git`, in plain words, or null when it cannot (as far as is visible). */
export function gitInternalsWrite(command: string): string | null {
  const flat = command.replace(/\\\r?\n/g, "").replace(/\\(.)/g, "$1").replace(/["']/g, "");
  const plumbing = PLUMBING.exec(flat);
  if (plumbing) return `rewrite git's index (git ${(plumbing[1] ?? plumbing[2]).toLowerCase()})`;
  const { parts, inner } = parse(command);
  for (const body of inner) {
    const nested = gitInternalsWrite(body);
    if (nested) return nested;
  }
  const tainted = new Set<string>(); // variables set to a .git path in this command
  let gitEnv = false; // GIT_DIR / GIT_INDEX_FILE set for the rest of the command
  let pipeMention = false; // the part piping into this one named .git
  let inGitDir = false; // an earlier `cd .git` (or a path under it) in this command
  for (const { words, piped } of parts) {
    const args = stripPrefix(words);
    const name = nameOf(args);
    // `bash -c '…'`: the script is a command line of its own.
    if (SHELLS.has(name)) {
      const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg));
      const nested = flag > 0 && args[flag + 1] ? gitInternalsWrite(args[flag + 1]) : null;
      if (nested) return nested;
    }
    const usesTainted = (word: string) => [...tainted].some((v) => word.includes(`$${v}`) || word.includes(`\${${v}`));
    const mentioned: boolean =
      pathWords(words).some((word) => mentionsGit(word) || usesTainted(word)) || gitEnv || inGitDir || (piped && pipeMention);
    if (mentioned && !isReader(words)) return "change files in the .git folder";
    // Remember what later parts of this command inherit.
    const assigning = name === "export" || name === "declare" || name === "local" || name === "readonly" ? args.slice(1) : words;
    for (const word of assigning) {
      const assign = /^([A-Za-z_]\w*)=(.*)$/.exec(word);
      if (!assign) continue;
      if (mentionsGit(assign[2]) || usesTainted(assign[2])) tainted.add(assign[1]);
      if (GIT_ENV.test(word) && (args.length === 0 || assigning !== words)) gitEnv = true;
    }
    if (name === "for" && args.slice(2).some(mentionsGit)) tainted.add(args[1] ?? "");
    if (name === "cd" || name === "pushd") {
      const to = args.slice(1).find((arg) => !arg.startsWith("-")) ?? "";
      // Into .git stays inside; `..` from inside may still be inside; anywhere else leaves it.
      inGitDir = mentionsGit(to) || usesTainted(to) || (inGitDir && to.startsWith(".."));
    }
    pipeMention = mentioned || (piped && pipeMention);
  }
  return null;
}
