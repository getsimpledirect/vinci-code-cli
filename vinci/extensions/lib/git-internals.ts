// CLI-114 (#356 follow-up): a shell command that may write git's internal files. Such a write
// (rebuilding the index with read-tree, moving .git/index aside) reaches the same effect as a
// declined `rm .git/index`, so the guard asks first.
//
// Fail closed on what is VISIBLE, not a blocklist of writers: a command asks when it names a path
// inside a .git directory (or GIT_DIR / GIT_INDEX_FILE / --git-dir, or a variable set to such a path
// in the same command), unless every part of it is a known reader. Exclusions (--exclude=.git, a
// negated or pruned find -path) and commit messages are not paths to write. Everyday git (add,
// commit, checkout, switch, branch, stash, reset, pull, fetch, status, log, diff) names no .git path.
// Known limits: script files, hidden or encoded paths, and variables set by an earlier command.

// The git plumbing that rewrites the index or the work tree from it: asks even with no .git path.
const PLUMBING = new Set(["read-tree", "update-index", "checkout-index"]);
// `.git` as a whole path component (not .github, .gitignore, my.git), also inside a script string.
const GIT_PATH = /(?:^|[^\w.-])\.git(?![\w-])/i;
// Ways to aim at the git dir or index without writing ".git".
const INDIRECT = /\bGIT_(?:DIR|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY)\b|--(?:absolute-)?git-dir\b|--git-(?:common-dir|path)\b/i;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
// Leading words that run the next word as the command (with the options they take).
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

/** Split at unquoted ; & | newline ( ) and backticks into simple commands, each a list of unquoted words. */
function commands(command: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  const endWord = () => {
    if (inWord && word !== "{" && word !== "}") words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  const text = command.replace(/\\\r?\n/g, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < text.length) word += text[++i];
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && i + 1 < text.length) {
      word += text[++i];
      inWord = true;
    } else if (ch === "&" && text[i + 1] === ">") {
      word += ch; // `&>file`: a redirect, not a background separator
      inWord = true;
    } else if (/[;&|\n()`]/.test(ch)) {
      if (ch === "(" && word.endsWith("$")) word = word.slice(0, -1);
      endCommand();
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
  endCommand();
  return out;
}

const isRedirect = (word: string) => /^(?:\d|&)?>[>|]?$/.test(word);

/** The command name and arguments after env assignments and wrappers (`timeout 5`, `nice -n 5`, `sudo -u x`). */
function stripPrefix(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) i++;
    else if (WRAPPERS.has(word.toLowerCase())) {
      const name = word.toLowerCase();
      i++;
      while (i < words.length && words[i].startsWith("-")) i += /^-[nucgp]$/.test(words[i]) || words[i] === "-o" ? 2 : 1;
      if (name === "timeout" && /^\d/.test(words[i] ?? "")) i++;
    } else break;
  }
  return words.slice(i);
}

/** The words that name paths: exclusion values and commit messages are dropped. */
function pathWords(words: string[]): string[] {
  const out: string[] = [];
  const name = (stripPrefix(words)[0] ?? "").split("/").pop()?.toLowerCase() ?? "";
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (/^--exclude(?:-dir|-from)?=/.test(word) || /^--message=/.test(word)) continue;
    if (/^--exclude(?:-dir|-from)?$/.test(word) || (name === "git" && /^(?:-m|--message|-F|--file)$/.test(word))) {
      i++;
      continue;
    }
    if (name === "git" && /^-m./.test(word)) continue;
    if (name === "find" && FIND_PATTERNS.has(word.toLowerCase())) {
      // A negated or pruned pattern excludes; a positive one (find . -path './.git/*' -delete) targets.
      const negated = words[i - 1] === "!" || words[i - 1] === "-not";
      const pruned = words[i + 2] === "-prune";
      if (!negated && !pruned) out.push(words[i + 1] ?? "");
      i++;
      continue;
    }
    out.push(word);
  }
  return out;
}

const mentionsGit = (word: string) => GIT_PATH.test(word) || INDIRECT.test(word);

/** True when this simple command only reads. */
function isReader(words: string[]): boolean {
  for (let i = 0; i < words.length - 1; i++) if (isRedirect(words[i]) && mentionsGit(words[i + 1])) return false;
  const plain = words.filter((word, i) => !isRedirect(word) && !(i > 0 && isRedirect(words[i - 1])));
  const args = stripPrefix(plain);
  if (!args.length) return true; // only assignments (D=.git): the command that USES it decides
  if (plain.some((word, i) => i < plain.length - args.length && WRAPPERS.has(word.toLowerCase()))) return false; // wrapped
  const name = (args[0].split("/").pop() ?? "").toLowerCase();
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
  if (name === "cp" || name === "rsync") {
    const operands = rest.filter((arg) => !arg.startsWith("-"));
    const target = rest.includes("-t") ? rest[rest.indexOf("-t") + 1] : operands.at(-1);
    return operands.length > 1 && !!target && !mentionsGit(target);
  }
  return false;
}

/** What the command may write inside `.git`, in plain words, or null when it cannot (as far as is visible). */
export function gitInternalsWrite(command: string): string | null {
  const parsed = commands(command);
  let mentioned = false;
  for (const words of parsed) {
    const args = stripPrefix(words);
    const name = (args[0]?.split("/").pop() ?? "").toLowerCase();
    if (name === "git") {
      const sub = args.slice(1).find((word, i, all) => PLUMBING.has(word.toLowerCase()) && !/^(?:-m|--message)$/.test(all[i - 1] ?? ""));
      if (sub) return `rewrite git's index (git ${sub.toLowerCase()})`;
    }
    // `bash -c '…'`: the script is a command line of its own.
    if (SHELLS.has(name)) {
      const script = args[args.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg)) + 1];
      const inner = args.some((arg) => /^-[a-z]*c[a-z]*$/i.test(arg)) && script ? gitInternalsWrite(script) : null;
      if (inner) return inner;
    }
    if (pathWords(words).some(mentionsGit)) mentioned = true;
  }
  if (!mentioned) return null;
  return parsed.every(isReader) ? null : "change files in the .git folder";
}
