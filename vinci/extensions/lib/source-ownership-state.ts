/** Shared dependency-ownership state across isolated Vinci extension loaders. */
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type SourceOwnershipStore = {
  candidates: Set<string>;
  inspected: Set<string>;
  successfulFileInspections: string[];
  successfulShellInspectionPaths: string[];
};

const STORE_KEY = "__vinciSourceOwnershipStateStore" as const;
type VinciGlobal = typeof globalThis & { [STORE_KEY]?: SourceOwnershipStore };
const vinciGlobal = globalThis as VinciGlobal;
const store = vinciGlobal[STORE_KEY] ?? {
  candidates: new Set<string>(),
  inspected: new Set<string>(),
  successfulFileInspections: [],
  successfulShellInspectionPaths: [],
};
vinciGlobal[STORE_KEY] = store;

function scanSedAddress(script: string, start: number): number {
  let pos = start;
  if (pos >= script.length) return -1;
  const ch = script[pos];
  if (ch === "$") return pos + 1;
  if (ch === "+" || (ch >= "0" && ch <= "9")) {
    if (ch === "+") {
      pos++;
      if (pos >= script.length || script[pos] < "0" || script[pos] > "9") return -1;
    }
    while (pos < script.length && script[pos] >= "0" && script[pos] <= "9") pos++;
    return pos;
  }
  if (ch === "/") {
    pos++;
    const bodyStart = pos;
    while (pos < script.length) {
      const c = script[pos];
      if (c === "\\") {
        if (pos + 1 >= script.length) return -1;
        pos += 2;
        continue;
      }
      if (c === "/") {
        return pos > bodyStart ? pos + 1 : -1;
      }
      pos++;
    }
    return -1;
  }
  return -1;
}

/** Linear-time verifier for read-only sed scripts (no backtracking). */
export function isReadOnlySedScript(script: string, options?: { requireSourcePrint?: boolean }): boolean {
  let pos = 0;
  let commands = 0;
  let printedSource = false;
  const len = script.length;
  const skipSpaces = () => {
    while (pos < len && /\s/.test(script[pos])) pos++;
  };

  skipSpaces();
  while (pos < len) {
    const addr1End = scanSedAddress(script, pos);
    if (addr1End !== -1) {
      pos = addr1End;
      const saved = pos;
      skipSpaces();
      if (pos < len && script[pos] === ",") {
        pos++;
        skipSpaces();
        const addr2End = scanSedAddress(script, pos);
        if (addr2End === -1) return false;
        pos = addr2End;
      } else {
        pos = saved;
      }
    }
    skipSpaces();
    if (pos < len && script[pos] === "!") {
      pos++;
      skipSpaces();
    }
    if (pos >= len || !"pq=ln".includes(script[pos])) return false;
    if (options?.requireSourcePrint && script[pos] === "=") return false;
    if (script[pos] === "p" || script[pos] === "l") {
      printedSource = true;
    }
    pos++;
    commands++;
    skipSpaces();
    if (pos < len && script[pos] === ";") {
      pos++;
      skipSpaces();
    }
  }
  return commands > 0 && (!options?.requireSourcePrint || printedSource);
}

export function matchesGnuLongOptionPrefix(
  word: string,
  fullFlag: string,
  minPrefixLen: number,
): boolean {
  if (!word.startsWith("--")) return false;
  const eq = word.indexOf("=");
  const flag = eq === -1 ? word : word.slice(0, eq);
  return flag.length >= minPrefixLen && fullFlag.startsWith(flag);
}

function scanSedFilterAddress(script: string, start: number): number {
  const len = script.length;
  let pos = start;
  if (pos >= len) return -1;
  const ch = script[pos];
  if (ch === "$") return pos + 1;
  if (ch >= "0" && ch <= "9") {
    while (pos < len && script[pos] >= "0" && script[pos] <= "9") pos++;
    if (pos < len && script[pos] === "~") {
      pos++;
      if (pos >= len || script[pos] < "0" || script[pos] > "9") return -1;
      while (pos < len && script[pos] >= "0" && script[pos] <= "9") pos++;
    }
    return pos;
  }
  if (ch === "+" || ch === "~") {
    pos++;
    if (pos >= len || script[pos] < "0" || script[pos] > "9") return -1;
    while (pos < len && script[pos] >= "0" && script[pos] <= "9") pos++;
    return pos;
  }
  if (ch === "/" || (ch === "\\" && pos + 1 < len)) {
    const delim = ch === "/" ? "/" : script[++pos];
    pos++;
    while (pos < len) {
      if (script[pos] === "\\") {
        if (pos + 1 >= len) return -1;
        pos += 2;
        continue;
      }
      if (script[pos] === delim) {
        pos++;
        while (pos < len && (script[pos] === "I" || script[pos] === "M")) pos++;
        return pos;
      }
      pos++;
    }
    return -1;
  }
  return -1;
}

const PURE_SED_COMMANDS = new Set([
  "p",
  "P",
  "d",
  "D",
  "g",
  "G",
  "h",
  "H",
  "n",
  "N",
  "x",
  "z",
  "=",
  "l",
  "q",
  "Q",
  "F",
  "v",
]);

export function sedExpressionMayWriteOrExec(
  script: string,
  options?: { rejectUnknownCommands?: boolean },
): boolean {
  const rejectUnknown = options?.rejectUnknownCommands ?? true;
  const len = script.length;
  let pos = 0;
  const skipWs = () => {
    while (pos < len && (script[pos] === " " || script[pos] === "\t")) pos++;
  };
  while (pos < len) {
    skipWs();
    while (pos < len && (script[pos] === ";" || script[pos] === "\n" || script[pos] === "}" || script[pos] === "{")) {
      pos++;
      skipWs();
    }
    if (pos >= len) break;
    if (script[pos] === "#") {
      while (pos < len && script[pos] !== "\n") pos++;
      continue;
    }
    const addr1End = scanSedFilterAddress(script, pos);
    if (addr1End !== -1) {
      pos = addr1End;
      skipWs();
      if (pos < len && script[pos] === ",") {
        pos++;
        skipWs();
        const addr2End = scanSedFilterAddress(script, pos);
        if (addr2End === -1) return rejectUnknown;
        pos = addr2End;
      }
    }
    skipWs();
    while (pos < len && script[pos] === "!") {
      pos++;
      skipWs();
    }
    if (pos >= len) break;
    const cmd = script[pos++];
    if (cmd === "w" || cmd === "W" || cmd === "e") return true;
    if (cmd === "s" || cmd === "y") {
      if (pos >= len) return rejectUnknown;
      const delim = script[pos++];
      for (let section = 0; section < 2; section++) {
        while (pos < len && script[pos] !== delim) {
          if (script[pos] === "\\") {
            if (pos + 1 >= len) return rejectUnknown;
            pos += 2;
            continue;
          }
          pos++;
        }
        if (pos >= len) return rejectUnknown;
        pos++;
      }
      if (cmd === "s") {
        while (pos < len && /[A-Za-z0-9]/.test(script[pos])) {
          const flag = script[pos++];
          if (flag === "w" || flag === "W" || flag === "e") return true;
        }
      }
      skipWs();
      if (pos < len && script[pos] !== ";" && script[pos] !== "\n" && script[pos] !== "}" && script[pos] !== "#") {
        if (rejectUnknown) return true;
      }
      continue;
    }
    if (cmd === "{" || cmd === "}" || cmd === ";") continue;
    if (cmd === ":" || cmd === "b" || cmd === "t" || cmd === "T") {
      while (pos < len && script[pos] !== ";" && script[pos] !== "\n" && script[pos] !== "}" && script[pos] !== "#") {
        pos++;
      }
      continue;
    }
    if (cmd === "a" || cmd === "c" || cmd === "i") {
      while (pos < len) {
        if (script[pos] === "\\") {
          if (pos + 1 < len) {
            pos += 2;
            continue;
          }
        }
        if (script[pos] === "\n") {
          pos++;
          break;
        }
        pos++;
      }
      continue;
    }
    if (PURE_SED_COMMANDS.has(cmd)) {
      if (cmd === "q" || cmd === "Q" || cmd === "l" || cmd === "v") {
        while (pos < len && script[pos] !== ";" && script[pos] !== "\n" && script[pos] !== "}" && script[pos] !== "#") {
          pos++;
        }
      }
      continue;
    }
    if (rejectUnknown) return true;
  }
  return false;
}

export function isPureSedInvocation(
  words: readonly string[],
  options?: { strictFlags?: boolean },
): boolean {
  const strictFlags = options?.strictFlags ?? true;
  const expressions: string[] = [];
  const positionals: string[] = [];
  let endOfOptions = false;
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (endOfOptions) {
      positionals.push(word);
      continue;
    }
    if (word === "--") {
      endOfOptions = true;
      continue;
    }
    if (word.startsWith("-") && word !== "-") {
      if (word.startsWith("--")) {
        if (matchesGnuLongOptionPrefix(word, "--in-place", 3)) return false;
        if (matchesGnuLongOptionPrefix(word, "--file", 3)) return false;
        if (matchesGnuLongOptionPrefix(word, "--expression", 3)) {
          if (word.includes("=")) {
            expressions.push(word.slice(word.indexOf("=") + 1));
          } else {
            const expr = words[++index];
            if (expr === undefined) return !strictFlags ? true : false;
            expressions.push(expr);
          }
          continue;
        }
        if (matchesGnuLongOptionPrefix(word, "--line-length", 3)) {
          if (!word.includes("=") && ++index >= words.length && strictFlags) return false;
          continue;
        }
        if (
          !strictFlags ||
          word === "--quiet" ||
          word === "--silent" ||
          word === "--regexp-extended" ||
          word === "--unbuffered" ||
          word === "--null-data" ||
          word === "--posix" ||
          word === "--sandbox"
        ) {
          continue;
        }
        return false;
      }
      for (let ci = 1; ci < word.length; ci++) {
        const flag = word[ci];
        if (flag === "i" || flag === "f") return false;
        if (flag === "e") {
          const expr = ci + 1 < word.length ? word.slice(ci + 1) : words[++index];
          if (expr === undefined) return !strictFlags ? true : false;
          expressions.push(expr);
          break;
        }
        if (flag === "l") {
          // On GNU `sed -l N`, `-l` consumes an optional numeric width (or `--` sentinel in gnu args);
          // on macOS/BSD `sed`, `-l` enables line buffering with NO argument, so `-l -i` or `-li` is `-i`.
          if (ci + 1 < word.length) {
            if (/^\d+$/.test(word.slice(ci + 1))) break;
            continue;
          }
          const nextWord = words[index + 1];
          if (nextWord === "--" || (nextWord !== undefined && /^\d+$/.test(nextWord))) {
            index++;
          }
          break;
        }
        if (!strictFlags || flag === "n" || flag === "E" || flag === "r" || flag === "u" || flag === "z") {
          continue;
        }
        return false;
      }
      continue;
    }
    positionals.push(word);
  }
  if (expressions.length === 0) {
    if (positionals.length === 0) return !strictFlags;
    expressions.push(positionals[0]);
  }
  return expressions.every(
    (expr) => !sedExpressionMayWriteOrExec(expr, { rejectUnknownCommands: strictFlags }),
  );
}

const SORT_VALUE_LONG_FLAGS: ReadonlyArray<readonly [string, number]> = [
  ["--temporary-directory", 3],
  ["--field-separator", 4],
  ["--files0-from", 5],
  ["--key", 3],
  ["--buffer-size", 3],
  ["--batch-size", 3],
  ["--parallel", 3],
  ["--random-source", 9],
  ["--sort", 3],
];

export function isPureSortInvocation(
  tokensOrWords: ReadonlyArray<string | { value: string; hasShellGlobOrContext?: boolean; hasShellExpansion?: boolean }>,
): boolean {
  for (let index = 1; index < tokensOrWords.length; index++) {
    const entry = tokensOrWords[index]!;
    if (typeof entry !== "string" && (entry.hasShellGlobOrContext || entry.hasShellExpansion)) {
      return false;
    }
    const word = typeof entry === "string" ? entry : entry.value;
    if (word === "--") {
      // Operands after `--` must still remain free of shell globs/expansions that could inject flags or extra args.
      for (let rest = index + 1; rest < tokensOrWords.length; rest++) {
        const tail = tokensOrWords[rest]!;
        if (typeof tail !== "string" && tail.hasShellGlobOrContext) {
          return false;
        }
      }
      break;
    }
    if (
      matchesGnuLongOptionPrefix(word, "--output", 3) ||
      matchesGnuLongOptionPrefix(word, "--compress-program", 4)
    ) {
      return false;
    }
    if (word.startsWith("--")) {
      if (
        !word.includes("=") &&
        SORT_VALUE_LONG_FLAGS.some(([flag, minLen]) => matchesGnuLongOptionPrefix(word, flag, minLen))
      ) {
        const val = tokensOrWords[++index];
        if (val && typeof val !== "string" && val.hasShellGlobOrContext) {
          return false;
        }
      }
      continue;
    }
    if (word.startsWith("-") && word.length > 1) {
      for (let charIdx = 1; charIdx < word.length; charIdx++) {
        const opt = word[charIdx];
        if (opt === "o") return false;
        if (opt === "T" || opt === "t" || opt === "k" || opt === "S") {
          if (charIdx === word.length - 1) {
            const val = tokensOrWords[++index];
            if (val && typeof val !== "string" && val.hasShellGlobOrContext) {
              return false;
            }
          }
          break;
        }
      }
    }
  }
  return true;
}

const UNIQ_VALUE_LONG_FLAGS: ReadonlyArray<readonly [string, number]> = [
  ["--skip-fields", 8],
  ["--skip-chars", 8],
  ["--check-chars", 4],
];

const UNIQ_SAFE_LONG_FLAGS: ReadonlyArray<readonly [string, number]> = [
  ["--count", 4],
  ["--repeated", 4],
  ["--ignore-case", 3],
  ["--unique", 3],
  ["--zero-terminated", 3],
  ["--all-repeated", 3],
  ["--group", 3],
  ["--help", 3],
  ["--version", 3],
];

export function isPureUniqOperands(
  tokens: ReadonlyArray<{ value: string; hasShellGlobOrContext?: boolean }>,
): boolean {
  let endOfOptions = false;
  let positionalCount = 0;
  for (let index = 1; index < tokens.length; index++) {
    const tok = tokens[index]!;
    if (tok.hasShellGlobOrContext) return false;
    const word = tok.value;
    if (endOfOptions) {
      positionalCount += 1;
      continue;
    }
    if (word === "--") {
      endOfOptions = true;
      continue;
    }
    if (word.startsWith("--")) {
      if (UNIQ_VALUE_LONG_FLAGS.some(([flag, minLen]) => matchesGnuLongOptionPrefix(word, flag, minLen))) {
        if (!word.includes("=") && (++index >= tokens.length || tokens[index]?.hasShellGlobOrContext)) {
          return false;
        }
        continue;
      }
      if (UNIQ_SAFE_LONG_FLAGS.some(([flag, minLen]) => matchesGnuLongOptionPrefix(word, flag, minLen))) {
        continue;
      }
      return false;
    }
    if (word.startsWith("-") && word !== "-") {
      if (/^-\d+$/.test(word)) continue;
      for (let charIdx = 1; charIdx < word.length; charIdx++) {
        const opt = word[charIdx];
        if (opt === "f" || opt === "s" || opt === "w") {
          if (charIdx === word.length - 1 && (++index >= tokens.length || tokens[index]?.hasShellGlobOrContext)) {
            return false;
          }
          break;
        }
        if ("cdDiuz".includes(opt)) continue;
        return false;
      }
      continue;
    }
    positionalCount += 1;
  }
  return positionalCount <= 1;
}

function trimAsciiShellWhitespace(text: string): string {
  return text.replace(/^[ \t\n]+|[ \t\n]+$/g, "");
}

function toPlatformSlashes(value: string): string {
  return process.platform === "win32" ? value.replaceAll("\\", "/") : value;
}

function cleanPath(path: string): string {
  const slashed = toPlatformSlashes(path);
  if (!slashed.trim()) return "";
  const normalized = posix.normalize(slashed);
  return normalized === "." ? "" : normalized.replace(/^\.\//, "");
}

function preserveParentRawPath(path: string): string {
  const slashed = toPlatformSlashes(path);
  if (!slashed.trim()) return "";
  const leadingSlash = slashed.startsWith("/");
  const parts: string[] = [];
  for (const part of slashed.split("/")) {
    if (!part || part === ".") continue;
    parts.push(part);
  }
  if (parts.length === 0) return leadingSlash ? "/" : "";
  return leadingSlash ? `/${parts.join("/")}` : parts.join("/");
}

function formatCwdRelativePath(targetAbs: string, baseCwd: string): string {
  const rel = toPlatformSlashes(relative(baseCwd, targetAbs));
  if (!rel || rel === ".") return "";
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return cleanPath(targetAbs);
  return cleanPath(rel);
}

function resolveWithExistingAncestorRealpath(absPath: string): string {
  try {
    return realpathSync.native(absPath);
  } catch {
    // Walk up until an existing ancestor (e.g. symlinked parent dir) can be resolved.
    const trailing: string[] = [];
    let current = absPath;
    while (current.length > 1) {
      const idx = current.lastIndexOf("/");
      if (idx === -1) break;
      const tail = current.slice(idx + 1);
      const parent = idx === 0 ? "/" : current.slice(0, idx);
      if (tail) trailing.unshift(tail);
      current = parent;
      try {
        const realParent = realpathSync.native(current);
        return trailing.length === 0
          ? realParent
          : `${realParent.replace(/\/+$/, "") || "/"}/${trailing.join("/")}`;
      } catch {
        // Keep walking up.
      }
    }
    return absPath;
  }
}

function normalizeOwnershipPath(rawPath: string, cwd?: string): string {
  const preserved = preserveParentRawPath(rawPath);
  if (!preserved) return "";
  const hasDotDot = preserved.split("/").includes("..");
  if (!cwd) {
    if (hasDotDot) return "";
    return cleanPath(preserved);
  }
  const resolvedCwd = resolve(cwd);
  let realCwd = resolvedCwd;
  try {
    realCwd = realpathSync.native(resolvedCwd);
  } catch {
    // Use resolvedCwd when cwd does not exist on disk.
  }
  const cwdPrefix = toPlatformSlashes(realCwd).replace(/\/+$/, "") || "/";
  const rawAbs = preserved.startsWith("/") ? preserved : `${cwdPrefix}/${preserved}`;
  if (hasDotDot) {
    try {
      const realTarget = realpathSync.native(rawAbs);
      return formatCwdRelativePath(realTarget, realCwd);
    } catch {
      // Never lexically collapse `..` when OS resolution fails (prevents symlink + `..` spoofing).
      return "";
    }
  }
  const canonicalTarget = resolveWithExistingAncestorRealpath(rawAbs);
  return formatCwdRelativePath(canonicalTarget, realCwd);
}

function joinDirPrefix(dirPrefix: string, target: string): string {
  const preserved = preserveParentRawPath(target);
  if (!preserved) return "";
  if (preserved.startsWith("/") || !dirPrefix) return preserved;
  return preserveParentRawPath(dirPrefix === "/" ? `/${preserved}` : `${dirPrefix}/${preserved}`);
}

function resolveReadToolTarget(rawPath: string, cwd?: string): string {
  const normalizedSpaces = rawPath.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  const stripped = normalizedSpaces.startsWith("@") ? normalizedSpaces.slice(1) : normalizedSpaces;
  let expanded = stripped;
  const home = homedir();
  if (expanded === "~") {
    expanded = home;
  } else if (expanded.startsWith("~/") || (process.platform === "win32" && expanded.startsWith("~\\"))) {
    expanded = join(home, expanded.slice(2));
  } else if (/^file:\/\//.test(expanded)) {
    try {
      expanded = fileURLToPath(expanded);
    } catch {
      return "";
    }
  }
  const slashed = toPlatformSlashes(expanded);
  if (!slashed) return "";
  const baseSlashed = cwd ? toPlatformSlashes(cwd) : "";
  const isAbs = slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed);
  if (!isAbs && !baseSlashed) {
    const collapsed = collapseLogicalRelativeSegments("", slashed);
    return collapsed === null ? "" : collapsed;
  }
  const combined = isAbs ? slashed : `${baseSlashed.replace(/\/+$/, "") || "/"}/${slashed}`;
  const resolved = collapseLexicalAbsolutePath(combined);
  if (!resolved || existsSync(resolved)) {
    return resolved;
  }
  const amPmVariant = resolved.replace(/ (AM|PM)\./gi, "\u202F$1.");
  if (amPmVariant !== resolved && existsSync(amPmVariant)) {
    return amPmVariant;
  }
  const nfdVariant = resolved.normalize("NFD");
  if (nfdVariant !== resolved && existsSync(nfdVariant)) {
    return nfdVariant;
  }
  const curlyVariant = resolved.replace(/'/g, "\u2019");
  if (curlyVariant !== resolved && existsSync(curlyVariant)) {
    return curlyVariant;
  }
  const nfdCurlyVariant = nfdVariant.replace(/'/g, "\u2019");
  if (nfdCurlyVariant !== resolved && existsSync(nfdCurlyVariant)) {
    return nfdCurlyVariant;
  }
  return resolved;
}

function collapseLexicalAbsolutePath(absoluteSlashed: string): string {
  const driveMatch = absoluteSlashed.match(/^([A-Za-z]:)(?:\/(.*))?$/);
  const root = driveMatch ? `${driveMatch[1]}/` : "/";
  const rest = driveMatch ? (driveMatch[2] ?? "") : absoluteSlashed.slice(1);
  const stack: string[] = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return root === "/" ? `/${stack.join("/")}` : `${root}${stack.join("/")}`;
}

function collapseLogicalRelativeSegments(base: string, relativeSlashed: string): string | null {
  const stack = base ? base.split("/").filter(Boolean) : [];
  for (const seg of relativeSlashed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.join("/");
}

function normalizeReadToolOwnershipPath(rawPath: string, cwd?: string): string {
  const resolvedTarget = resolveReadToolTarget(rawPath, cwd);
  return resolvedTarget ? normalizeOwnershipPath(resolvedTarget, cwd) : "";
}

function inputPath(input: unknown, cwd?: string): string {
  if (!input || typeof input !== "object") return "";
  const value = input as { path?: unknown; file_path?: unknown };
  return normalizeReadToolOwnershipPath(String(value.path ?? value.file_path ?? ""), cwd);
}

function shellCommand(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  return String((input as { command?: unknown }).command ?? "");
}

function pathMatches(candidate: string, inspected: string): boolean {
  return Boolean(candidate) && inspected === candidate;
}

function countPrecedingBackslashes(text: string, pos: number): number {
  let count = 0;
  for (let i = pos - 1; i >= 0 && text[i] === "\\"; i--) {
    count++;
  }
  return count;
}

function nextUnescapedCharIndex(text: string, startIndex: number): number {
  let cursor = startIndex;
  while (cursor + 1 < text.length && text[cursor] === "\\" && text[cursor + 1] === "\n") {
    cursor += 2;
  }
  return cursor;
}

function prevUnescapedCharIndex(text: string, startIndex: number): number {
  let cursor = startIndex;
  while (cursor >= 1 && text[cursor] === "\n" && countPrecedingBackslashes(text, cursor) % 2 === 1) {
    cursor -= 2;
  }
  return cursor;
}

function isShellCommentStart(text: string, index: number): boolean {
  let prev = index - 1;
  while (prev >= 0 && text[prev] === "\n" && countPrecedingBackslashes(text, prev) % 2 === 1) {
    prev -= 2;
  }
  if (prev < 0) return true;
  const ch = text[prev];
  if (!/[ \t\n;|&(){}]/.test(ch)) return false;
  return countPrecedingBackslashes(text, prev) % 2 === 0;
}

function hasOnlyTrailingComments(text: string, fromIndex: number): boolean {
  for (let tail = fromIndex; tail < text.length; tail++) {
    const ch = text[tail];
    if (ch === " " || ch === "\t" || ch === "\n") continue;
    if (ch === "#" && isShellCommentStart(text, tail)) {
      while (tail + 1 < text.length && text[tail + 1] !== "\n") tail++;
      continue;
    }
    return false;
  }
  return true;
}

function safeAndChainSegments(command: string): string[] | undefined {
  const segments: string[] = [];
  let quote: "'" | '"' | null = null;
  let start = 0;
  for (let index = 0; index < command.length; index++) {
    const character = command[index];
    if (quote === "'") {
      if (character === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (character === "\\") {
        if (index + 1 >= command.length) return undefined;
        if ('$`"\\'.includes(command[index + 1])) index++;
        continue;
      }
      if (character === "`" || character === "$") return undefined;
      if (character === '"') quote = null;
      continue;
    }
    if (character === "\\") {
      if (index + 1 >= command.length) return undefined;
      index++;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (
      character === "`" ||
      character === "$" ||
      character === "<" ||
      character === ">" ||
      character === "(" ||
      character === ")" ||
      character === "{" ||
      character === "}"
    ) {
      return undefined;
    }
    if (character === "#" && isShellCommentStart(command, index)) {
      const segment = trimAsciiShellWhitespace(command.slice(start, index));
      while (index + 1 < command.length && command[index + 1] !== "\n") {
        index++;
      }
      if (!hasOnlyTrailingComments(command, index + 1)) return undefined;
      if (!segment) return undefined;
      segments.push(segment);
      return segments;
    }
    if (character === "\n") {
      const pendingSegment = trimAsciiShellWhitespace(command.slice(start, index));
      if (!pendingSegment) {
        start = index + 1;
        continue;
      }
      if (!hasOnlyTrailingComments(command, index + 1)) return undefined;
      segments.push(pendingSegment);
      return segments;
    }
    if (character === "|") return undefined;
    if (character === "&") {
      const nextAmp = nextUnescapedCharIndex(command, index + 1);
      if (command[nextAmp] !== "&") return undefined;
      const segment = trimAsciiShellWhitespace(command.slice(start, index));
      if (!segment) return undefined;
      segments.push(segment);
      index = nextAmp;
      start = nextAmp + 1;
    }
    if (character === ";") return undefined;
  }
  if (quote) return undefined;
  const segment = trimAsciiShellWhitespace(command.slice(start));
  if (!segment) return undefined;
  segments.push(segment);
  return segments;
}

export interface ParsedShellToken {
  word: string;
  hasUnquotedGlob: boolean;
  hasShellContext: boolean;
  hadQuoteOrEscape: boolean;
  isAssignment: boolean;
  hasShellExpansion?: boolean;
}

const ANSI_C_PROBE_CACHE_KEY = Symbol.for("vinci.sourceOwnership.ansiCUnicodeSupportByShell");

function getAnsiCProbeCache(): Map<string, boolean> {
  const holder = globalThis as Record<PropertyKey, unknown>;
  if (!(holder[ANSI_C_PROBE_CACHE_KEY] instanceof Map)) {
    holder[ANSI_C_PROBE_CACHE_KEY] = new Map<string, boolean>();
  }
  return holder[ANSI_C_PROBE_CACHE_KEY] as Map<string, boolean>;
}

/** Reset the shared ANSI-C Unicode probe cache (for cold probe tests). */
export function resetAnsiCUnicodeProbeCacheForTests(): void {
  getAnsiCProbeCache().clear();
}

export function sanitizedShellProbeEnv(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...environment };
  for (const key of Object.keys(env)) {
    if (
      /(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|ACCESS_?KEY|CLIENT_?SECRET|AUTH)(?:$|_)/i.test(
        key,
      ) ||
      /^(?:VINCI_SECURITY_|VINCI_SANDBOX_|BASH_FUNC_|LD_|DYLD_)/.test(key) ||
      [
        "BASH_ENV",
        "ENV",
        "SHELLOPTS",
        "BASHOPTS",
        "BASH_XTRACEFD",
        "CDPATH",
        "GLOBIGNORE",
        "PROMPT_COMMAND",
        "IFS",
      ].includes(key)
    ) {
      delete env[key];
    }
  }
  return env;
}

const DEFAULT_PROBE_BASH_PATHS = ["/bin/bash"] as const;
let probeBashCandidatesOverride: readonly string[] | undefined;

/** Test-only override for primary probe bash paths before PATH lookup. */
export function setDefaultProbeBashPathsForTests(paths?: readonly string[]): void {
  probeBashCandidatesOverride = paths;
}

function findExecutableOnPath(binaryName: string, pathEnv: string | undefined): string | null {
  if (!pathEnv) return null;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = resolve(dir, binaryName);
    try {
      const st = statSync(candidate);
      if (!st.isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Ignore missing or non-executable entries.
    }
  }
  return null;
}

export function resolveDefaultProbeShell(
  bashCandidates: readonly string[] = probeBashCandidatesOverride ?? DEFAULT_PROBE_BASH_PATHS,
  fallbackShellPath = "/bin/sh",
  pathEnv: string | undefined = process.env.PATH,
): string {
  for (const candidate of bashCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  const bashOnPath = findExecutableOnPath("bash", pathEnv);
  if (bashOnPath) return bashOnPath;
  return existsSync(fallbackShellPath) ? fallbackShellPath : "/bin/sh";
}

function supportsAnsiCUnicodeEscapes(shellPath?: string): boolean {
  const shell = shellPath && existsSync(shellPath) ? shellPath : resolveDefaultProbeShell();
  const cache = getAnsiCProbeCache();
  const cached = cache.get(shell);
  if (cached !== undefined) return cached;
  const isBash = /(?:^|\/)bash(?:\.exe)?$/i.test(shell);
  const args = isBash
    ? ["--noprofile", "--norc", "-c", "printf '%s' $'\\u0041'"]
    : ["-c", "printf '%s' $'\\u0041'"];
  let supported = false;
  try {
    const out = execFileSync(shell, args, {
      encoding: "utf8",
      timeout: 2000,
      env: { ...sanitizedShellProbeEnv(), PATH: "/bin:/usr/bin" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    supported = out === "A";
  } catch {
    supported = false;
  }
  cache.set(shell, supported);
  return supported;
}

function readAnsiCEscapeBytes(
  text: string,
  slashIndex: number,
  allowUnicode = supportsAnsiCUnicodeEscapes(),
): { bytes: number[]; isNul?: boolean; isUnicodeEscape?: boolean; nextIndex: number } {
  const next = text[slashIndex + 1];
  if (next === undefined) return { bytes: [0x5c], nextIndex: slashIndex + 1 };
  const simple: Record<string, number> = {
    a: 0x07,
    b: 0x08,
    e: 0x1b,
    E: 0x1b,
    f: 0x0c,
    n: 0x0a,
    r: 0x0d,
    t: 0x09,
    v: 0x0b,
    "\\": 0x5c,
    "'": 0x27,
    '"': 0x22,
    "?": 0x3f,
  };
  if (next in simple) return { bytes: [simple[next]], nextIndex: slashIndex + 2 };
  if (next >= "0" && next <= "7") {
    const match = /^[0-7]{1,3}/.exec(text.slice(slashIndex + 1));
    const oct = match?.[0] ?? next;
    const byte = Number.parseInt(oct, 8) & 0xff;
    return {
      bytes: byte === 0 ? [] : [byte],
      isNul: byte === 0,
      nextIndex: slashIndex + 1 + oct.length,
    };
  }
  if (next === "x") {
    const match = /^[0-9a-fA-F]{1,2}/.exec(text.slice(slashIndex + 2));
    if (match) {
      const byte = Number.parseInt(match[0], 16) & 0xff;
      return {
        bytes: byte === 0 ? [] : [byte],
        isNul: byte === 0,
        nextIndex: slashIndex + 2 + match[0].length,
      };
    }
    return { bytes: [0x5c, 0x78], nextIndex: slashIndex + 2 };
  }
  if (next === "u" || next === "U") {
    if (allowUnicode) {
      const limit = next === "u" ? 4 : 8;
      const match = new RegExp(`^[0-9a-fA-F]{1,${limit}}`).exec(text.slice(slashIndex + 2));
      if (match) {
        const codePoint = Number.parseInt(match[0], 16);
        if (codePoint <= 0x10ffff) {
          if (codePoint === 0) {
            return {
              bytes: [],
              isNul: true,
              isUnicodeEscape: true,
              nextIndex: slashIndex + 2 + match[0].length,
            };
          }
          return {
            bytes: [...Buffer.from(String.fromCodePoint(codePoint), "utf8")],
            isUnicodeEscape: true,
            nextIndex: slashIndex + 2 + match[0].length,
          };
        }
      }
    }
    return {
      bytes: [...Buffer.from(`\\${next}`, "utf8")],
      isUnicodeEscape: true,
      nextIndex: slashIndex + 2,
    };
  }
  if (next === "c" && slashIndex + 2 < text.length) {
    const ctrl = text[slashIndex + 2];
    const code = ctrl === "?" ? 0x7f : ctrl.charCodeAt(0) & 0x1f;
    return {
      bytes: code === 0 ? [] : [code],
      isNul: code === 0,
      nextIndex: slashIndex + 3,
    };
  }
  const nextUnit = nextCodePointSlice(text, slashIndex + 1);
  return { bytes: [...Buffer.from(`\\${nextUnit}`, "utf8")], nextIndex: slashIndex + 1 + nextUnit.length };
}

function nextCodePointSlice(text: string, index: number): string {
  const cp = text.codePointAt(index);
  return cp !== undefined && cp > 0xffff ? text.slice(index, index + 2) : text.slice(index, index + 1);
}

function collapseDoubleQuotedLineContinuations(segment: string, startIndex: number): string {
  let out = "";
  for (let i = startIndex; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === "\\" && i + 1 < segment.length) {
      if (segment[i + 1] === "\n") {
        i++;
        continue;
      }
      out += ch + segment[++i];
      continue;
    }
    out += ch;
  }
  return out;
}

function containsUnescapedCommandSub(inner: string): boolean {
  for (let index = 0; index < inner.length; index++) {
    const ch = inner[index];
    if (ch === "\\") {
      index++;
      continue;
    }
    if (ch === "`") return true;
    if (ch === "$") {
      const next = inner[index + 1];
      if (next === "(") return true;
      if (next === "{" && (inner[index + 2] === " " || inner[index + 2] === "\t" || inner[index + 2] === "\n" || inner[index + 2] === "|")) {
        return true;
      }
    }
  }
  return false;
}

function doubleQuotedDollarHasMultiWordOrSubshell(segment: string, dollarIndex: number): boolean {
  const tail = collapseDoubleQuotedLineContinuations(segment, dollarIndex + 1);
  const next = tail[0];
  if (next === "(" || next === "@") return true;
  if (next !== "{") return false;
  let depth = 1;
  let cursor = 1;
  let innerQuote: "'" | '"' | null = null;
  while (cursor < tail.length && depth > 0) {
    const ch = tail[cursor];
    if (innerQuote) {
      if (ch === "\\" && innerQuote === '"' && cursor + 1 < tail.length) {
        cursor += 2;
        continue;
      }
      if (ch === innerQuote) innerQuote = null;
      cursor++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      innerQuote = ch;
    } else if (ch === "\\") {
      cursor += 2;
      continue;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) break;
    }
    cursor++;
  }
  if (depth !== 0) return true;
  const inner = tail.slice(1, cursor);
  if (/^[ \t\n|]/.test(inner) || containsUnescapedCommandSub(inner)) return true;
  return (
    /^@(?=$|[:#%/^,@+?=-])/.test(inner) ||
    /^(?:!)?[A-Za-z_][A-Za-z0-9_]*\[@\](?=$|[:#%/^,@+?=-])/.test(inner) ||
    /^![A-Za-z_][A-Za-z0-9_]*@(?=$|[:#%/^,@+?=-])/.test(inner)
  );
}

export function parseShellTokens(segment: string): ParsedShellToken[] | undefined {
  const tokens: ParsedShellToken[] = [];
  let token = "";
  let hasToken = false;
  let hasUnquotedGlob = false;
  let hasShellContext = false;
  let hasShellExpansion = false;
  let hadQuoteOrEscape = false;
  let isAssignment = false;
  let quote: "'" | '"' | null = null;
  const resetWord = () => {
    token = "";
    hasToken = false;
    hasUnquotedGlob = false;
    hasShellContext = false;
    hasShellExpansion = false;
    hadQuoteOrEscape = false;
    isAssignment = false;
  };
  for (let index = 0; index < segment.length; index++) {
    const character = segment[index];
    if (quote) {
      if (character === quote) quote = null;
      else if (character === "\\" && quote === '"' && index + 1 < segment.length) {
        const next = segment[index + 1];
        if (next === "\n") {
          index++;
          continue;
        }
        if ('$`"\\'.includes(next)) {
          token += segment[++index];
          continue;
        }
        token += character;
      } else {
        if (quote === '"' && (character === "$" || character === "`")) {
          hasShellExpansion = true;
        }
        if (
          quote === '"' &&
          (character === "`" ||
            (character === "$" && doubleQuotedDollarHasMultiWordOrSubshell(segment, index)))
        ) {
          hasShellContext = true;
        }
        token += character;
      }
      continue;
    }
    if (character === "$" && index + 1 < segment.length && segment[index + 1] === "'") {
      hasToken = true;
      hadQuoteOrEscape = true;
      index += 2;
      const ansiBytes: number[] = [];
      let truncatedByNul = false;
      while (index < segment.length && segment[index] !== "'") {
        if (segment[index] === "\\") {
          if (index + 1 >= segment.length) return undefined;
          const esc = readAnsiCEscapeBytes(segment, index);
          if (!truncatedByNul) {
            ansiBytes.push(...esc.bytes);
            if (esc.isNul) truncatedByNul = true;
          }
          index = esc.nextIndex;
          continue;
        }
        const unit = nextCodePointSlice(segment, index);
        if (!truncatedByNul) ansiBytes.push(...Buffer.from(unit, "utf8"));
        index += unit.length;
      }
      if (index >= segment.length) return undefined;
      token += Buffer.from(ansiBytes).toString("utf8");
      continue;
    }
    if (character === "$" && index + 1 < segment.length && segment[index + 1] === '"') {
      hasToken = true;
      hadQuoteOrEscape = true;
      hasShellExpansion = true;
      quote = '"';
      index++;
      continue;
    }
    if (character === "'" || character === '"') {
      hasToken = true;
      hadQuoteOrEscape = true;
      quote = character;
      continue;
    }
    if (character === "\\" && index + 1 < segment.length) {
      const next = segment[++index];
      if (next !== "\n") {
        hasToken = true;
        hadQuoteOrEscape = true;
        token += next;
      }
      continue;
    }
    if (character === " " || character === "\t" || character === "\n") {
      if (hasToken) {
        tokens.push({ word: token, hasUnquotedGlob, hasShellContext, hasShellExpansion, hadQuoteOrEscape, isAssignment });
      }
      resetWord();
      continue;
    }
    if (character === "*" || character === "?" || character === "[") {
      hasUnquotedGlob = true;
      hasShellContext = true;
    }
    if (character === "$" || character === "`") {
      hasShellExpansion = true;
      hasShellContext = true;
    }
    if (character === "~" || character === "{" || character === "}") {
      hasShellContext = true;
    }
    if (
      character === "=" &&
      !isAssignment &&
      !hadQuoteOrEscape &&
      !hasUnquotedGlob &&
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(token)
    ) {
      isAssignment = true;
    }
    hasToken = true;
    token += character;
  }
  if (quote) return undefined;
  if (hasToken) {
    tokens.push({ word: token, hasUnquotedGlob, hasShellContext, hasShellExpansion, hadQuoteOrEscape, isAssignment });
  }
  return tokens;
}

export function shellWords(segment: string): string[] | undefined {
  return parseShellTokens(segment)?.map((entry) => entry.word);
}

function hasSedQuitCommand(script: string): boolean {
  const withoutRegexAddresses = script.replace(/\/(?:\\.|[^/\\])*\//g, "");
  return withoutRegexAddresses.includes("q");
}

function readOnlySedOperands(
  words: readonly string[],
  tokens?: readonly ParsedShellToken[],
): string[] | undefined {
  if (tokens?.[0]?.hasUnquotedGlob) return undefined;
  let quiet = false;
  let endOfOptions = false;
  const scripts: string[] = [];
  const operands: string[] = [];
  const operandHasGlob: boolean[] = [];
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    const hasGlob = tokens?.[index]?.hasUnquotedGlob ?? false;
    if (endOfOptions) {
      operands.push(word);
      operandHasGlob.push(hasGlob);
      continue;
    }
    if (word === "--") {
      endOfOptions = true;
      continue;
    }
    if (hasGlob && word.startsWith("-")) return undefined;
    if (word === "-n" || word === "--quiet" || word === "--silent") {
      quiet = true;
      continue;
    }
    if (word === "-E" || word === "-r" || word === "--regexp-extended" || word === "-u" || word === "--unbuffered") {
      continue;
    }
    if (word === "-e") {
      const expr = words[++index];
      if (!expr) return undefined;
      scripts.push(expr);
      continue;
    }
    if (word.startsWith("--expression=")) {
      const expr = word.slice("--expression=".length);
      if (!expr) return undefined;
      scripts.push(expr);
      continue;
    }
    if (/^-[nEru]+$/.test(word)) {
      if (word.includes("n")) quiet = true;
      continue;
    }
    if (word.startsWith("-")) return undefined;
    operands.push(word);
    operandHasGlob.push(hasGlob);
  }
  if (!quiet) return undefined;
  if (scripts.length === 0) {
    const first = operands.shift();
    operandHasGlob.shift();
    if (!first) return undefined;
    scripts.push(first);
  }
  if (operands.length === 0) return undefined;
  if (operandHasGlob.some(Boolean)) return undefined;
  if (!scripts.every((script) => isReadOnlySedScript(script, { requireSourcePrint: true }))) return undefined;
  // A quitting sed script (e.g. `1p;1q`) exits after the matching file and leaves later operands unread.
  if (operands.length > 1 && scripts.some(hasSedQuitCommand)) return undefined;
  return operands;
}

function parseCdInvocation(words: readonly string[]): { physical: boolean; target: string } | null {
  if (words[0] !== "cd") return null;
  let physical = false;
  let index = 1;
  for (; index < words.length; index++) {
    const word = words[index];
    if (word === "--") {
      index++;
      break;
    }
    if (!word.startsWith("-") || word === "-") break;
    if (!/^-[LP]+$/.test(word)) return null;
    for (let charIndex = 1; charIndex < word.length; charIndex++) {
      physical = word[charIndex] === "P";
    }
  }
  if (index !== words.length - 1) return null;
  const target = words[index];
  if (!target || target === "-" || target.startsWith("~")) return null;
  return { physical, target };
}

function hasUnquotedShellGlob(segment: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "*" || ch === "?" || ch === "[") {
      return true;
    }
  }
  return false;
}

function nextDirPrefixAfterCd(dirPrefix: string | null, words: readonly string[], cwd?: string): string | null {
  const parsed = parseCdInvocation(words);
  if (!parsed) return null;
  const slashed = toPlatformSlashes(parsed.target);
  if (parsed.physical) {
    if (!cwd) return null;
    const rawPhysical = slashed.startsWith("/")
      ? preserveParentRawPath(slashed)
      : dirPrefix === null
        ? null
        : dirPrefix.startsWith("/") || /^[A-Za-z]:\//.test(dirPrefix)
          ? `${dirPrefix.replace(/\/+$/, "") || "/"}/${slashed}`
          : dirPrefix
            ? `${cwd.replace(/\/+$/, "") || "/"}/${dirPrefix.replace(/\/+$/, "")}/${slashed}`
            : `${cwd.replace(/\/+$/, "") || "/"}/${slashed}`;
    if (!rawPhysical) return null;
    try {
      return toPlatformSlashes(realpathSync.native(rawPhysical));
    } catch {
      return null;
    }
  }
  if (slashed.startsWith("/")) return collapseLexicalAbsolutePath(slashed);
  const next = slashed.replace(/\/+$/, "");
  if (!next || next === ".") return dirPrefix;
  if (dirPrefix === null) return null;
  if (dirPrefix.startsWith("/") || /^[A-Za-z]:\//.test(dirPrefix)) {
    return collapseLexicalAbsolutePath(`${dirPrefix.replace(/\/+$/, "") || "/"}/${next}`);
  }
  return collapseLogicalRelativeSegments(dirPrefix, next);
}

const KNOWN_CAT_SHORT_FLAGS = /^-[benstuvAET]+$/;
const KNOWN_CAT_LONG_FLAGS = new Set([
  "--show-all",
  "--number-nonblank",
  "--show-ends",
  "--number",
  "--squeeze-blank",
  "--show-tabs",
  "--show-nonprinting",
]);

function catOperands(words: readonly string[], tokens?: readonly ParsedShellToken[]): string[] {
  if (tokens?.[0]?.hasUnquotedGlob) return [];
  const operands: string[] = [];
  let endOfOptions = false;
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    const hasGlob = tokens?.[index]?.hasUnquotedGlob ?? false;
    if (!endOfOptions && word === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && word.startsWith("-")) {
      if (hasGlob) return [];
      if (word === "-") continue;
      if (KNOWN_CAT_SHORT_FLAGS.test(word) || KNOWN_CAT_LONG_FLAGS.has(word)) continue;
      return [];
    }
    if (!word || word === "-" || hasGlob) continue;
    operands.push(word);
  }
  return operands;
}

function resolveShellOperand(dirPrefix: string | null, operand: string, cwd?: string): string {
  const preserved = preserveParentRawPath(operand);
  if (!preserved) return "";
  if (preserved.startsWith("/")) return normalizeOwnershipPath(preserved, cwd);
  if (dirPrefix === null) return "";
  return normalizeOwnershipPath(joinDirPrefix(dirPrefix, preserved), cwd);
}

interface FallbackShellItem {
  prevOp: "&&" | "||" | null;
  segment: string;
}

interface FallbackShellStatement {
  items: FallbackShellItem[];
  background: boolean;
}

interface PendingHeredoc {
  delimiterBytes: Buffer;
  stripLeadingTabs: boolean;
  quoted: boolean;
}

function parseHeredocOperator(
  command: string,
  operatorStart: number,
  secondLtStart = operatorStart + 1,
): { operatorText: string; nextIndex: number; spec: PendingHeredoc; hasAnsiCUnicodeEscape: boolean } | undefined {
  let cursor = nextUnescapedCharIndex(command, secondLtStart + 1);
  let operatorText = command.slice(operatorStart, cursor);
  let stripLeadingTabs = false;
  let quoted = false;
  if (command[cursor] === "-") {
    stripLeadingTabs = true;
    operatorText += "-";
    cursor = nextUnescapedCharIndex(command, cursor + 1);
  }
  while (cursor < command.length) {
    if (command[cursor] === " " || command[cursor] === "\t") {
      operatorText += command[cursor];
      cursor++;
      continue;
    }
    if (command[cursor] === "\\" && command[cursor + 1] === "\n") {
      operatorText += "\\\n";
      cursor += 2;
      continue;
    }
    break;
  }
  const delimiterBytesList: number[] = [];
  let hasDelimiterToken = false;
  let truncatedByNul = false;
  let hasAnsiCUnicodeEscape = false;
  const pushDelimiterText = (value: string) => {
    if (!truncatedByNul && value.length > 0) {
      delimiterBytesList.push(...Buffer.from(value, "utf8"));
    }
  };
  while (cursor < command.length) {
    if (command[cursor] === "\\" && command[cursor + 1] === "\n") {
      operatorText += "\\\n";
      cursor += 2;
      continue;
    }
    const ch = command[cursor];
    const afterDollar = ch === "$" ? nextUnescapedCharIndex(command, cursor + 1) : -1;
    if (ch === "$" && afterDollar < command.length && command[afterDollar] === "'") {
      quoted = true;
      hasDelimiterToken = true;
      operatorText += command.slice(cursor, afterDollar + 1);
      cursor = afterDollar + 1;
      while (cursor < command.length && command[cursor] !== "'") {
        if (command[cursor] === "\\") {
          if (cursor + 1 >= command.length) return undefined;
          const esc = readAnsiCEscapeBytes(command, cursor);
          if (esc.isUnicodeEscape) hasAnsiCUnicodeEscape = true;
          operatorText += command.slice(cursor, esc.nextIndex);
          if (!truncatedByNul) {
            delimiterBytesList.push(...esc.bytes);
            if (esc.isNul) truncatedByNul = true;
          }
          cursor = esc.nextIndex;
          continue;
        }
        const unit = nextCodePointSlice(command, cursor);
        operatorText += unit;
        pushDelimiterText(unit);
        cursor += unit.length;
      }
      if (cursor >= command.length) return undefined;
      operatorText += "'";
      cursor++;
      continue;
    }
    if (ch === "$" && afterDollar < command.length && command[afterDollar] === '"') {
      operatorText += command.slice(cursor, afterDollar);
      cursor = afterDollar;
    }
    const active = command[cursor];
    if (active === "'" || active === '"') {
      quoted = true;
      hasDelimiterToken = true;
      const q = active;
      operatorText += q;
      cursor++;
      while (cursor < command.length && command[cursor] !== q) {
        if (q === '"' && command[cursor] === "\\") {
          if (cursor + 1 < command.length && command[cursor + 1] === "\n") {
            operatorText += "\\\n";
            cursor += 2;
            continue;
          }
          if (cursor + 1 < command.length && '$`"\\'.includes(command[cursor + 1])) {
            operatorText += command[cursor];
            cursor++;
          }
        }
        const unit = nextCodePointSlice(command, cursor);
        operatorText += unit;
        pushDelimiterText(unit);
        cursor += unit.length;
      }
      if (cursor >= command.length) return undefined;
      operatorText += q;
      cursor++;
      continue;
    }
    if (active === "\\") {
      if (cursor + 1 >= command.length) return undefined;
      if (command[cursor + 1] === "\n") {
        operatorText += "\\\n";
        cursor += 2;
        continue;
      }
      quoted = true;
      hasDelimiterToken = true;
      const escapedUnit = nextCodePointSlice(command, cursor + 1);
      operatorText += command[cursor] + escapedUnit;
      pushDelimiterText(escapedUnit);
      cursor += 1 + escapedUnit.length;
      continue;
    }
    if (/[ \t\n;|&<>()]/.test(active)) break;
    hasDelimiterToken = true;
    const unit = nextCodePointSlice(command, cursor);
    operatorText += unit;
    pushDelimiterText(unit);
    cursor += unit.length;
  }
  if (!hasDelimiterToken) return undefined;
  return {
    operatorText,
    nextIndex: cursor,
    spec: { delimiterBytes: Buffer.from(delimiterBytesList), stripLeadingTabs, quoted },
    hasAnsiCUnicodeEscape,
  };
}

const GIT_SAFE_NO_ARG_FLAGS = new Set([
  "--no-pager",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
]);

/** Extract the git subcommand when no dangerous global/helper options are present. */
export function readOnlyGitSubcommand(words: readonly string[]): string | undefined {
  if (
    words.some(
      (w) =>
        w === "-c" ||
        (w.startsWith("-c") && !w.startsWith("--")) ||
        w === "--config-env" ||
        w.startsWith("--config-env=") ||
        w === "--exec-path" ||
        w.startsWith("--exec-path=") ||
        w === "--textconv" ||
        w === "--ext-diff" ||
        w.startsWith("-O") ||
        /^--(?:output|ext-diff)(?:=|$)/.test(w),
    )
  ) {
    return undefined;
  }
  let index = 1;
  while (index < words.length) {
    const word = words[index];
    if (GIT_SAFE_NO_ARG_FLAGS.has(word)) {
      index++;
      continue;
    }
    if (word === "-C" || word === "--git-dir" || word === "--work-tree" || word === "--namespace") {
      if (!words[index + 1]) return undefined;
      index += 2;
      continue;
    }
    if (word.startsWith("-C") && !word.startsWith("--") && word.length > 2) {
      index++;
      continue;
    }
    if (
      word.startsWith("--git-dir=") ||
      word.startsWith("--work-tree=") ||
      word.startsWith("--namespace=")
    ) {
      if (!word.slice(word.indexOf("=") + 1)) return undefined;
      index++;
      continue;
    }
    if (word.startsWith("-")) return undefined;
    return word;
  }
  return undefined;
}

/** Quote-aware splitter for `;`, `\n`, standalone `&`, `&&`, `||`, and `|` operators. Returns undefined on unclosed quotes. */
export function splitQuotedShellSegments(command: string): string[] | undefined {
  const segments: string[] = [];
  let quote: "'" | '"' | null = null;
  let start = 0;
  for (let index = 0; index < command.length; index++) {
    const ch = command[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && index + 1 < command.length) {
        index++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\" && index + 1 < command.length) {
      if (command[index + 1] === "\n") {
        index++;
        continue;
      }
      index++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      segments.push(command.slice(start, index));
      start = index + 1;
      continue;
    }
    if (ch === "&") {
      const nextAmp = nextUnescapedCharIndex(command, index + 1);
      if (command[nextAmp] === "&") {
        segments.push(command.slice(start, index));
        index = nextAmp;
        start = nextAmp + 1;
        continue;
      }
      const prevIdx = prevUnescapedCharIndex(command, index - 1);
      if ((prevIdx < 0 || (command[prevIdx] !== ">" && command[prevIdx] !== "<")) && command[nextAmp] !== ">") {
        segments.push(command.slice(start, index));
        start = index + 1;
        continue;
      }
    }
    if (ch === "|") {
      segments.push(command.slice(start, index));
      const nextPipe = nextUnescapedCharIndex(command, index + 1);
      if (command[nextPipe] === "|") index = nextPipe;
      start = index + 1;
      continue;
    }
  }
  if (quote) return undefined;
  segments.push(command.slice(start));
  return segments;
}

function skipPendingHeredocBodies(
  command: string,
  bodyStartIndex: number,
  pendingHeredocs: PendingHeredoc[],
): number | undefined {
  let cursor = bodyStartIndex;
  while (pendingHeredocs.length > 0) {
    if (cursor > command.length) return undefined;
    const spec = pendingHeredocs[0];
    let logicalLine = "";
    let finishedAtEof = false;
    while (true) {
      const lineEnd = command.indexOf("\n", cursor);
      const rawLine = lineEnd === -1 ? command.slice(cursor) : command.slice(cursor, lineEnd);
      const hasNewline = lineEnd !== -1;
      cursor = hasNewline ? lineEnd + 1 : command.length;
      if (hasNewline && !spec.quoted && countPrecedingBackslashes(rawLine, rawLine.length) % 2 === 1) {
        logicalLine += rawLine.slice(0, -1);
        continue;
      }
      logicalLine += rawLine;
      finishedAtEof = !hasNewline;
      break;
    }
    const normalized = spec.stripLeadingTabs ? logicalLine.replace(/^\t+/, "") : logicalLine;
    if (Buffer.from(normalized, "utf8").equals(spec.delimiterBytes)) pendingHeredocs.shift();
    if (finishedAtEof) {
      return pendingHeredocs.length === 0 ? command.length : undefined;
    }
  }
  return cursor - 1;
}

function splitFallbackShellStatements(command: string): FallbackShellStatement[] {
  const statements: FallbackShellStatement[] = [];
  let currentStatement: FallbackShellItem[] = [];
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  let braceDepth = 0;
  let cleaned = "";
  let prevOp: "&&" | "||" | null = null;
  let pendingLineContinuationOp: "&&" | "||" | null = null;
  const pendingHeredocs: PendingHeredoc[] = [];

  const pushItem = (nextOp: "&&" | "||" | null) => {
    const segment = trimAsciiShellWhitespace(cleaned);
    cleaned = "";
    if (segment) {
      currentStatement.push({ prevOp: pendingLineContinuationOp ?? prevOp, segment });
      pendingLineContinuationOp = null;
      prevOp = nextOp;
    } else if (nextOp !== null) {
      pendingLineContinuationOp = null;
      prevOp = nextOp;
    } else if (prevOp !== null) {
      pendingLineContinuationOp = prevOp;
      prevOp = null;
    }
  };

  const endStatement = (background = false) => {
    pushItem(null);
    if (currentStatement.length > 0) {
      statements.push({ items: currentStatement, background });
      currentStatement = [];
    }
    prevOp = null;
    pendingLineContinuationOp = null;
  };

  for (let index = 0; index < command.length; index++) {
    const ch = command[index];
    if (quote === "'") {
      cleaned += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        if (index + 1 < command.length && command[index + 1] === "\n") {
          index++;
          continue;
        }
        cleaned += ch;
        if (index + 1 < command.length) cleaned += command[++index];
        continue;
      }
      cleaned += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "$" && index + 1 < command.length && command[index + 1] === "'") {
      cleaned += "$'";
      index += 2;
      while (index < command.length && command[index] !== "'") {
        cleaned += command[index];
        if (command[index] === "\\") {
          if (index + 1 >= command.length) return [];
          cleaned += command[++index];
        }
        index++;
      }
      if (index >= command.length) return [];
      cleaned += "'";
      continue;
    }
    if (ch === "\\") {
      if (index + 1 < command.length && command[index + 1] === "\n") {
        index++;
        continue;
      }
      cleaned += ch;
      if (index + 1 < command.length) cleaned += command[++index];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cleaned += ch;
      continue;
    }
    if (ch === "#" && isShellCommentStart(command, index)) {
      while (index + 1 < command.length && command[index + 1] !== "\n") {
        index++;
      }
      continue;
    }
    if (ch === "<") {
      const nextLt = nextUnescapedCharIndex(command, index + 1);
      const nextNextLt = nextUnescapedCharIndex(command, nextLt + 1);
      const prevLt = prevUnescapedCharIndex(command, index - 1);
      if (command[nextLt] === "<" && command[nextNextLt] !== "<" && (prevLt < 0 || command[prevLt] !== "<")) {
        const parsed = parseHeredocOperator(command, index, nextLt);
        if (!parsed) return [];
        cleaned += parsed.operatorText;
        pendingHeredocs.push(parsed.spec);
        index = parsed.nextIndex - 1;
        continue;
      }
    }
    if (ch === "(") {
      parenDepth++;
      cleaned += ch;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      cleaned += ch;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      cleaned += ch;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
      cleaned += ch;
      continue;
    }
    if (ch === "\n") {
      if (parenDepth === 0 && braceDepth === 0) {
        if (trimAsciiShellWhitespace(cleaned) === "" && (prevOp !== null || pendingLineContinuationOp !== null)) {
          pendingLineContinuationOp = pendingLineContinuationOp ?? prevOp;
          prevOp = null;
        } else {
          endStatement();
        }
      } else {
        cleaned += ch;
      }
      if (pendingHeredocs.length > 0) {
        const resumedIndex = skipPendingHeredocBodies(command, index + 1, pendingHeredocs);
        if (resumedIndex === undefined) return [];
        index = resumedIndex;
      }
      continue;
    }
    if (parenDepth > 0 || braceDepth > 0) {
      cleaned += ch;
      continue;
    }
    if (ch === ";") {
      endStatement();
      continue;
    }
    if (ch === "&") {
      const nextAmp = nextUnescapedCharIndex(command, index + 1);
      if (command[nextAmp] === "&") {
        pushItem("&&");
        index = nextAmp;
        prevOp = "&&";
        continue;
      }
      const prevIdx = prevUnescapedCharIndex(command, index - 1);
      if ((prevIdx < 0 || (command[prevIdx] !== ">" && command[prevIdx] !== "<")) && command[nextAmp] !== ">") {
        endStatement(true);
        continue;
      }
    }
    if (ch === "|") {
      const nextPipe = nextUnescapedCharIndex(command, index + 1);
      if (command[nextPipe] === "|") {
        pushItem("||");
        index = nextPipe;
        prevOp = "||";
        continue;
      }
    }
    cleaned += ch;
  }
  if (pendingHeredocs.length > 0) return [];
  endStatement();
  return statements;
}

function hasNonEmptyShellReadOutput(output: string | undefined): boolean {
  if (output === undefined || output === "(no output)") return false;
  return output.split(/\r?\n/).some((line) => line.trim().length > 0);
}

const ENV_TAINT_NAME_RE = /^(?:IFS|PATH|LD_[^=]*|DYLD_[^=]*|ENV|BASH_ENV)(?:=|$)/;
const ENV_MUTATION_BUILTINS = new Set(["export", "declare", "typeset", "local", "readonly", "unset"]);

const COMPOUND_LEADING_TOKENS = new Set([
  "if",
  "elif",
  "else",
  "then",
  "while",
  "until",
  "for",
  "select",
  "case",
  "do",
  "in",
  "!",
  "{",
  "time",
]);

function stripCompoundPrefixes(tokens: readonly ParsedShellToken[]): readonly ParsedShellToken[] {
  let idx = 0;
  while (idx < tokens.length) {
    const w = tokens[idx].word;
    if (!tokens[idx].hadQuoteOrEscape && (COMPOUND_LEADING_TOKENS.has(w) || /^\(+$/.test(w))) {
      idx++;
      continue;
    }
    if (!tokens[idx].hadQuoteOrEscape && w.startsWith("(") && w.length > 1) {
      return [{ ...tokens[idx], word: w.replace(/^\(+/, "") }, ...tokens.slice(idx + 1)];
    }
    break;
  }
  return idx === 0 ? tokens : tokens.slice(idx);
}

function splitCompoundCommandSlices(segment: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < segment.length) i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "{" ||
      ch === "}" ||
      ch === "(" ||
      ch === ")" ||
      ch === "\n" ||
      ch === "!"
    ) {
      const piece = segment.slice(start, i).trim();
      if (piece) chunks.push(piece);
      start = i + 1;
    }
  }
  const tail = segment.slice(start).trim();
  if (tail) chunks.push(tail);
  return chunks;
}

function rawSliceMutatesCommandLookupEnv(chunk: string): boolean {
  const words = chunk
    .split(/[ \t]+/)
    .map((part) => part.replace(/['"\\]/g, ""))
    .filter(Boolean);
  let idx = 0;
  while (idx < words.length && COMPOUND_LEADING_TOKENS.has(words[idx])) {
    idx++;
  }
  while (idx < words.length) {
    const w = words[idx];
    if (w === "builtin") {
      let next = idx + 1;
      if (words[next] === "--") next++;
      idx = next;
      continue;
    }
    if (w === "command") {
      let next = idx + 1;
      while (words[next] === "-p") next++;
      if (words[next] === "--") next++;
      idx = next;
      continue;
    }
    if (ENV_MUTATION_BUILTINS.has(w)) {
      return words.slice(idx + 1).some((arg) => !arg.startsWith("-") && ENV_TAINT_NAME_RE.test(arg));
    }
    if (words[idx].includes("=") && ENV_TAINT_NAME_RE.test(words[idx])) {
      idx++;
      if (idx >= words.length) return true;
      continue;
    }
    return false;
  }
  return false;
}

function segmentOrCompoundMutatesCommandLookupEnv(
  segment: string,
  rawTokens?: readonly ParsedShellToken[],
): boolean {
  if (rawTokens && rawTokens.length > 0) {
    if (segmentMutatesCommandLookupEnv(rawTokens)) return true;
    const stripped = stripCompoundPrefixes(rawTokens);
    if (stripped !== rawTokens && segmentMutatesCommandLookupEnv(stripped)) return true;
  }
  if (!rawTokens || /[;|&(){}\n!]/.test(segment)) {
    for (const chunk of splitCompoundCommandSlices(segment)) {
      const chunkTokens = parseShellTokens(chunk);
      if (chunkTokens && chunkTokens.length > 0) {
        if (segmentMutatesCommandLookupEnv(chunkTokens)) return true;
        const strippedChunk = stripCompoundPrefixes(chunkTokens);
        if (strippedChunk !== chunkTokens && segmentMutatesCommandLookupEnv(strippedChunk)) return true;
      } else if (rawSliceMutatesCommandLookupEnv(chunk)) {
        return true;
      }
    }
  }
  return false;
}

function segmentMutatesCommandLookupEnv(tokens: readonly ParsedShellToken[]): boolean {
  const effective = stripLeadingAssignments(tokens);
  if (effective.length === 0) {
    return tokens.some((t) => ENV_TAINT_NAME_RE.test(t.word));
  }
  const unwrapped = unwrapBuiltinTokens(tokens, ENV_MUTATION_BUILTINS, { allowBang: true });
  const cmd = unwrapped[0]?.word;
  if (cmd && ENV_MUTATION_BUILTINS.has(cmd)) {
    return unwrapped.slice(1).some((t) => !t.word.startsWith("-") && ENV_TAINT_NAME_RE.test(t.word));
  }
  return false;
}

function addShellSegmentReadPaths(
  words: readonly string[],
  dirPrefix: string | null,
  cwd: string | undefined,
  addPath: (resolved: string) => void,
  allowSedReads = true,
  tokens?: readonly ParsedShellToken[],
): void {
  const effectiveTokens = tokens ? stripLeadingAssignments(tokens) : undefined;
  if (
    tokens &&
    effectiveTokens &&
    tokens
      .slice(0, tokens.length - effectiveTokens.length)
      .some((t) => ENV_TAINT_NAME_RE.test(t.word))
  ) {
    return;
  }
  const effectiveWords = effectiveTokens ? effectiveTokens.map((t) => t.word) : words;
  const executable = effectiveWords[0];
  if (executable === "cat") {
    for (const operand of catOperands(effectiveWords, effectiveTokens)) {
      const resolved = resolveShellOperand(dirPrefix, operand, cwd);
      if (resolved) addPath(resolved);
    }
  } else if (executable === "sed") {
    if (!allowSedReads) return;
    const operands = readOnlySedOperands(effectiveWords, effectiveTokens);
    if (!operands) return;
    for (const operand of operands) {
      if (!operand || operand === "-") continue;
      const resolved = resolveShellOperand(dirPrefix, operand, cwd);
      if (resolved) addPath(resolved);
    }
  }
}

const COMPOUND_OPEN_KEYWORDS = new Set(["if", "while", "until", "for", "select", "case"]);
const COMPOUND_MID_KEYWORDS = new Set(["then", "elif", "else", "do", "in"]);
const COMPOUND_CLOSE_KEYWORDS = new Set(["fi", "done", "esac"]);

const DIRECTORY_BUILTIN_RE = /\b(?:cd|pushd|popd)(?:[ \t\n\r]|$)/;
const DIR_BUILTINS = new Set(["cd", "pushd", "popd"]);
const EXIT_RETURN_BUILTINS = new Set(["exit", "return"]);

function stripLeadingAssignments(tokens: readonly ParsedShellToken[]): readonly ParsedShellToken[] {
  let idx = 0;
  while (idx < tokens.length && tokens[idx].isAssignment) {
    idx++;
  }
  return idx === 0 ? tokens : tokens.slice(idx);
}

function unwrapBuiltinTokens(
  tokens: readonly ParsedShellToken[],
  targetBuiltins: ReadonlySet<string>,
  options?: { allowBang?: boolean },
): readonly ParsedShellToken[] {
  let idx = 0;
  if (options?.allowBang && idx < tokens.length && tokens[idx].word === "!" && !tokens[idx].hadQuoteOrEscape) {
    idx++;
  }
  while (idx < tokens.length && tokens[idx].isAssignment) {
    idx++;
  }
  while (idx < tokens.length) {
    const w = tokens[idx].word;
    if (w === "builtin") {
      let next = idx + 1;
      if (tokens[next]?.word === "--") next++;
      if (
        next < tokens.length &&
        (targetBuiltins.has(tokens[next].word) ||
          tokens[next].word === "builtin" ||
          tokens[next].word === "command")
      ) {
        idx = next;
        continue;
      }
      return tokens.slice(idx);
    }
    if (w === "command") {
      let next = idx + 1;
      while (next < tokens.length && tokens[next].word === "-p") next++;
      if (tokens[next]?.word === "--") next++;
      if (
        next < tokens.length &&
        (targetBuiltins.has(tokens[next].word) || tokens[next].word === "command" || tokens[next].word === "builtin")
      ) {
        idx = next;
        continue;
      }
      return tokens.slice(idx);
    }
    break;
  }
  return tokens.slice(idx);
}

function unwrapDirectoryBuiltin(tokens: readonly ParsedShellToken[]): string[] {
  return unwrapBuiltinTokens(tokens, DIR_BUILTINS).map((entry) => entry.word);
}

function isShellExitOrReturn(tokens: readonly ParsedShellToken[]): boolean {
  const head = unwrapBuiltinTokens(tokens, EXIT_RETURN_BUILTINS, { allowBang: true })[0]?.word;
  return head === "exit" || head === "return";
}

function stripSimpleOutputRedirectsForDirBuiltin(segment: string): string | undefined {
  if (/[|<`$(){}]/.test(segment)) return undefined;
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      out += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < segment.length) {
        out += ch + segment[++i];
        continue;
      }
      if (ch === '"') quote = null;
      out += ch;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= segment.length) return undefined;
      out += ch + segment[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "&") {
      if (segment[i + 1] === ">") {
        i++;
        if (segment[i + 1] === ">") i++;
        while (i + 1 < segment.length && (segment[i + 1] === " " || segment[i + 1] === "\t")) i++;
        let wordQuote: "'" | '"' | null = null;
        while (i + 1 < segment.length) {
          const c = segment[i + 1];
          if (!wordQuote && /[ \t\n]/.test(c)) break;
          i++;
          if (wordQuote === "'") {
            if (c === "'") wordQuote = null;
          } else if (wordQuote === '"') {
            if (c === "\\" && i + 1 < segment.length) i++;
            else if (c === '"') wordQuote = null;
          } else if (c === "'" || c === '"') {
            wordQuote = c;
          } else if (c === "\\" && i + 1 < segment.length) {
            i++;
          }
        }
        continue;
      }
      return undefined;
    }
    if (ch === ">") {
      out = out.replace(/(?:^|[ \t])\d+$/, (m) => (m[0] === " " || m[0] === "\t" ? m[0] : ""));
      if (segment[i + 1] === ">" || segment[i + 1] === "&") i++;
      while (i + 1 < segment.length && (segment[i + 1] === " " || segment[i + 1] === "\t")) i++;
      let wordQuote: "'" | '"' | null = null;
      while (i + 1 < segment.length) {
        const c = segment[i + 1];
        if (!wordQuote && /[ \t\n]/.test(c)) break;
        i++;
        if (wordQuote === "'") {
          if (c === "'") wordQuote = null;
        } else if (wordQuote === '"') {
          if (c === "\\" && i + 1 < segment.length) i++;
          else if (c === '"') wordQuote = null;
        } else if (c === "'" || c === '"') {
          wordQuote = c;
        } else if (c === "\\" && i + 1 < segment.length) {
          i++;
        }
      }
      continue;
    }
    out += ch;
  }
  return quote ? undefined : out;
}

function applyDirStackBuiltin(
  dirStack: Array<string | null>,
  cmdWords: readonly string[],
  rawSegment: string,
  cwd?: string,
): boolean {
  const cmd = cmdWords[0];
  if (cmd !== "cd" && cmd !== "pushd" && cmd !== "popd") return false;
  if (hasUnquotedShellGlob(rawSegment)) {
    dirStack.splice(0, dirStack.length, null);
    return true;
  }
  if (cmd === "cd") {
    dirStack[0] = nextDirPrefixAfterCd(dirStack[0] ?? null, cmdWords, cwd);
    return true;
  }
  if (cmd === "pushd") {
    const args = cmdWords.slice(1);
    if (args.length === 0) {
      if (dirStack.length < 2) {
        dirStack.splice(0, dirStack.length, null);
      } else {
        const top = dirStack[0];
        dirStack[0] = dirStack[1];
        dirStack[1] = top;
      }
      return true;
    }
    const target = args.length === 2 && args[0] === "--" ? args[1] : args.length === 1 ? args[0] : null;
    if (!target || target.startsWith("-") || target.startsWith("+")) {
      dirStack.splice(0, dirStack.length, null);
      return true;
    }
    const nextTop = nextDirPrefixAfterCd(dirStack[0] ?? null, ["cd", "--", target], cwd);
    if (nextTop === null) {
      dirStack.splice(0, dirStack.length, null);
    } else {
      dirStack.unshift(nextTop);
    }
    return true;
  }
  // popd
  const popArgs = cmdWords.slice(1);
  if (popArgs.some((a) => a !== "--")) {
    dirStack.splice(0, dirStack.length, null);
    return true;
  }
  if (dirStack.length > 1) {
    dirStack.shift();
  } else {
    dirStack.splice(0, dirStack.length, null);
  }
  return true;
}

function segmentContainsDirectoryBuiltin(
  segment: string,
  isDirBuiltinCmd: boolean,
  rawWords?: readonly string[],
): boolean {
  if (isDirBuiltinCmd || DIRECTORY_BUILTIN_RE.test(segment)) return true;
  if (rawWords?.some((word) => word === "cd" || word === "pushd" || word === "popd")) {
    return true;
  }
  const splitTokens = parseShellTokens(segment.replace(/[|&;()<>]/g, " "));
  return Boolean(
    splitTokens?.some((entry) => entry.word === "cd" || entry.word === "pushd" || entry.word === "popd"),
  );
}

function commandHasAnsiCUnicodeInHeredoc(command: string): boolean {
  let quote: "'" | '"' | null = null;
  const pendingHeredocs: PendingHeredoc[] = [];
  for (let index = 0; index < command.length; index++) {
    const ch = command[index];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        if (index + 1 < command.length) index++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "$" && index + 1 < command.length && command[index + 1] === "'") {
      index += 2;
      while (index < command.length && command[index] !== "'") {
        if (command[index] === "\\") index++;
        index++;
      }
      continue;
    }
    if (ch === "\\") {
      if (index + 1 < command.length) index++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && isShellCommentStart(command, index)) {
      while (index + 1 < command.length && command[index + 1] !== "\n") {
        index++;
      }
      continue;
    }
    if (ch === "\n") {
      if (pendingHeredocs.length > 0) {
        const resumedIndex = skipPendingHeredocBodies(command, index + 1, pendingHeredocs);
        if (resumedIndex === undefined) return false;
        index = resumedIndex;
      }
      continue;
    }
    if (ch === "<") {
      const prevLt = prevUnescapedCharIndex(command, index - 1);
      if (prevLt >= 0 && command[prevLt] === "<") continue;
      const secondLt = nextUnescapedCharIndex(command, index + 1);
      if (command[secondLt] === "<") {
        const third = nextUnescapedCharIndex(command, secondLt + 1);
        if (command[third] === "<") {
          index = third;
          continue;
        }
        const parsed = parseHeredocOperator(command, index, secondLt);
        if (parsed?.hasAnsiCUnicodeEscape) return true;
        if (parsed) {
          pendingHeredocs.push(parsed.spec);
          index = parsed.nextIndex - 1;
        }
      }
    }
  }
  return false;
}

function completeShellInspectionPaths(
  command: string,
  cwd?: string,
  options?: { allowSedReads?: boolean },
): string[] {
  const paths: string[] = [];
  const dirStack: Array<string | null> = [""];
  let compoundDepth = 0;
  let compoundTouchedCd = false;
  const statements = splitFallbackShellStatements(command);
  for (let stmtIndex = 0; stmtIndex < statements.length; stmtIndex++) {
    const statement = statements[stmtIndex];
    const items = statement.items;
    const isLastStatement = stmtIndex === statements.length - 1;
    let inOrBranch = false;
    let conditionalCd = false;

    for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
      const { prevOp, segment } = items[itemIndex];
      if (prevOp === "||") inOrBranch = true;
      const isOrConditional = inOrBranch || prevOp === "||";
      const isAndConditional = prevOp === "&&";
      const isConditionalStatement = isOrConditional || isAndConditional;
      const hasLaterOrInStatement = items.slice(itemIndex + 1).some((later) => later.prevOp === "||");

      const strippedDirSeg = stripSimpleOutputRedirectsForDirBuiltin(segment);
      const rawTokens = parseShellTokens(strippedDirSeg ?? segment);
      const rawWords = rawTokens?.map((entry) => entry.word);
      const dirWords = rawTokens ? unwrapDirectoryBuiltin(rawTokens) : undefined;
      const isDirBuiltinCmd =
        Boolean(dirWords?.length) && DIR_BUILTINS.has(dirWords![0]);
      const hasDirBuiltin = segmentContainsDirectoryBuiltin(segment, isDirBuiltinCmd, rawWords);
      const firstWord = rawWords?.[0] ?? "";
      if (segmentOrCompoundMutatesCommandLookupEnv(segment, rawTokens)) {
        return paths;
      }
      if (COMPOUND_OPEN_KEYWORDS.has(firstWord)) {
        compoundDepth++;
        if (hasDirBuiltin) {
          dirStack.splice(0, dirStack.length, null);
          compoundTouchedCd = true;
        }
        continue;
      }
      if (COMPOUND_CLOSE_KEYWORDS.has(firstWord)) {
        compoundDepth = Math.max(0, compoundDepth - 1);
        if (compoundDepth === 0 && compoundTouchedCd) {
          dirStack.splice(0, dirStack.length, null);
          compoundTouchedCd = false;
        }
        continue;
      }
      if (compoundDepth === 0 && rawTokens && isShellExitOrReturn(rawTokens)) {
        if (!statement.background) return paths;
        continue;
      }
      if (compoundDepth > 0 || COMPOUND_MID_KEYWORDS.has(firstWord) || firstWord === "!") {
        if (rawTokens && segmentMutatesCommandLookupEnv(rawTokens)) {
          return paths;
        }
        if (hasDirBuiltin) {
          dirStack.splice(0, dirStack.length, null);
          compoundTouchedCd = true;
        }
        continue;
      }

      const isGuaranteedIfOuterExitsZero =
        isLastStatement && !statement.background && !isOrConditional && !hasLaterOrInStatement;

      if (/[|<>`$(){}&]/.test(segment)) {
        if (isDirBuiltinCmd && strippedDirSeg !== undefined && isGuaranteedIfOuterExitsZero) {
          applyDirStackBuiltin(dirStack, dirWords!, strippedDirSeg, cwd);
          conditionalCd = isConditionalStatement;
        } else if (hasDirBuiltin) {
          dirStack.splice(0, dirStack.length, null);
          conditionalCd = isConditionalStatement;
        }
        continue;
      }
      if (!rawWords || rawWords.length === 0) {
        if (hasDirBuiltin) {
          dirStack.splice(0, dirStack.length, null);
          conditionalCd = isConditionalStatement;
        }
        continue;
      }
      if (isDirBuiltinCmd) {
        if (!isGuaranteedIfOuterExitsZero) {
          dirStack.splice(0, dirStack.length, null);
          conditionalCd = true;
        } else {
          applyDirStackBuiltin(dirStack, dirWords!, segment, cwd);
          conditionalCd = isConditionalStatement;
        }
        continue;
      }
      if (rawTokens && isShellExitOrReturn(rawTokens)) {
        if (!statement.background) return paths;
        continue;
      }
      if (rawTokens && segmentMutatesCommandLookupEnv(rawTokens)) {
        return paths;
      }
      if (!isGuaranteedIfOuterExitsZero) continue;
      addShellSegmentReadPaths(
        rawWords,
        dirStack[0] ?? null,
        cwd,
        (resolved) => paths.push(resolved),
        options?.allowSedReads ?? true,
        rawTokens,
      );
    }
    if (inOrBranch || conditionalCd) {
      dirStack.splice(0, dirStack.length, null);
    }
  }
  return paths;
}

function shellReadInspectionPaths(
  command: string,
  cwd?: string,
  options?: { allowSedReads?: boolean },
): string[] {
  const segments = safeAndChainSegments(command);
  if (!segments) return Array.from(new Set<string>(completeShellInspectionPaths(command, cwd, options)));
  const paths = new Set<string>();
  const dirStack: Array<string | null> = [""];
  for (const segment of segments) {
    const tokens = parseShellTokens(segment);
    const words = tokens?.map((entry) => entry.word);
    if (!tokens || !words || words.length === 0) continue;
    if (isShellExitOrReturn(tokens)) break;
    if (segmentOrCompoundMutatesCommandLookupEnv(segment, tokens)) break;
    const dirWords = unwrapDirectoryBuiltin(tokens);
    if (DIR_BUILTINS.has(dirWords[0])) {
      applyDirStackBuiltin(dirStack, dirWords, segment, cwd);
      continue;
    }
    addShellSegmentReadPaths(
      words,
      dirStack[0] ?? null,
      cwd,
      (resolved) => paths.add(resolved),
      options?.allowSedReads ?? true,
      tokens,
    );
  }
  return Array.from(paths);
}

export function resetVinciSourceOwnership(): void {
  store.candidates.clear();
  store.inspected.clear();
  store.successfulFileInspections.length = 0;
  store.successfulShellInspectionPaths.length = 0;
}

export function addVinciSourceOwnershipCandidates(paths: readonly string[], cwd?: string): void {
  for (const rawPath of paths) {
    const path = normalizeOwnershipPath(rawPath, cwd);
    if (!path) continue;
    store.candidates.add(path);
    if (
      store.successfulFileInspections.some((inspected) => pathMatches(path, inspected)) ||
      store.successfulShellInspectionPaths.some((inspected) => pathMatches(path, inspected))
    ) {
      store.inspected.add(path);
    }
  }
}

export function recordVinciSourceInspection(path: string, cwd?: string): void {
  const inspected = normalizeReadToolOwnershipPath(path, cwd);
  if (!inspected) return;
  store.successfulFileInspections.push(inspected);
  if (store.successfulFileInspections.length > 24) store.successfulFileInspections.shift();
  for (const candidate of store.candidates) {
    if (pathMatches(candidate, inspected)) store.inspected.add(candidate);
  }
}

function hasUnquotedShellMetaOrExpansion(text: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quote === "'") {
      if (character === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (character === "\\") {
        if (index + 1 < text.length && '$`"\\'.includes(text[index + 1])) {
          index++;
        }
        continue;
      }
      if (character === "`" || character === "$") return true;
      if (character === '"') quote = null;
      continue;
    }
    if (character === "\\") {
      if (index + 1 < text.length) index++;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if ("|<>`$(){}&".includes(character)) return true;
  }
  return quote !== null;
}

function isSilentCdInvocation(words: readonly string[]): boolean {
  if (words[0] !== "cd") return false;
  if (words.length === 1) return true;
  if (parseCdInvocation(words)) return true;
  let index = 1;
  for (; index < words.length; index++) {
    const word = words[index];
    if (word === "--") {
      index++;
      break;
    }
    if (!word.startsWith("-") || word === "-") break;
    if (!/^-[LP]+$/.test(word)) return false;
  }
  if (index === words.length) return true;
  if (index !== words.length - 1) return false;
  return words[index].startsWith("~");
}

function isGuaranteedSilentSegment(segment: string, depth = 0): boolean {
  const trimmed = trimAsciiShellWhitespace(segment);
  if (!trimmed) return true;
  if (depth < 2) {
    const wrapped =
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("(") && trimmed.endsWith(")"));
    if (wrapped) {
      const inner = trimmed.slice(1, -1);
      const innerStatements = splitFallbackShellStatements(inner);
      if (innerStatements.length === 0) return false;
      return innerStatements.every(
        (stmt) =>
          !stmt.background &&
          stmt.items.every((item) => item.prevOp !== "||" && isGuaranteedSilentSegment(item.segment, depth + 1)),
      );
    }
  }
  if (hasUnquotedShellMetaOrExpansion(trimmed)) return false;
  const words = shellWords(trimmed);
  if (!words || words.length === 0) return false;
  return words[0] === "true" || words[0] === ":";
}

function commandHasSingleOutputSed(command: string): boolean {
  const statements = splitFallbackShellStatements(command);
  if (statements.length === 0) return false;
  let outputProducerCount = 0;
  let sawReadOnlySed = false;
  for (const statement of statements) {
    if (statement.background) return false;
    for (let index = 0; index < statement.items.length; index++) {
      const { prevOp, segment } = statement.items[index]!;
      if (prevOp === "||") return false;
      if (isGuaranteedSilentSegment(segment)) continue;
      if (hasUnquotedShellMetaOrExpansion(segment)) return false;
      const tokens = parseShellTokens(segment);
      const words = tokens?.map((entry) => entry.word);
      if (!words || words.length === 0) return false;
      // Only allow silent `cd` in a single-statement `&&` chain gating the subsequent command
      // (so cd failure fails the whole tool call rather than emitting stderr before `; true`).
      if (
        statements.length === 1 &&
        index < statement.items.length - 1 &&
        statement.items[index + 1]!.prevOp === "&&" &&
        isSilentCdInvocation(words)
      ) {
        continue;
      }
      outputProducerCount += 1;
      if (outputProducerCount > 1) return false;
      const operands = words[0] === "sed" ? readOnlySedOperands(words, tokens) : undefined;
      sawReadOnlySed = operands !== undefined && operands.length === 1;
    }
  }
  return outputProducerCount === 1 && sawReadOnlySed;
}

export function recordVinciSourceShellInspection(
  command: string,
  cwd?: string,
  output?: string,
  options?: { hasStdout?: boolean; customShellUsed?: boolean },
): void {
  // If execution attested zero non-whitespace stdout bytes, output came purely from stderr
  // (e.g. failed cd/cat/sed masked by `; true`) and never inspected any source lines.
  if (options?.hasStdout === false) return;
  if (options?.customShellUsed && commandHasAnsiCUnicodeInHeredoc(command)) return;
  const allowSedReads = hasNonEmptyShellReadOutput(output) && commandHasSingleOutputSed(command);
  for (const inspected of shellReadInspectionPaths(command, cwd, { allowSedReads })) {
    store.successfulShellInspectionPaths.push(inspected);
    if (store.successfulShellInspectionPaths.length > 24) store.successfulShellInspectionPaths.shift();
    for (const candidate of store.candidates) {
      if (pathMatches(candidate, inspected)) store.inspected.add(candidate);
    }
  }
}

export function pendingVinciSourceOwnershipPaths(): string[] {
  return Array.from(store.candidates).filter((path) => !store.inspected.has(path));
}

/** True only for a read that satisfies a currently pending dependency-ownership checkpoint. */
export function isPendingVinciSourceOwnershipInspection(toolName: string, input: unknown, cwd?: string): boolean {
  const pending = pendingVinciSourceOwnershipPaths();
  if (toolName === "read") {
    const path = inputPath(input, cwd);
    return pending.some((candidate) => pathMatches(candidate, path));
  }
  if (toolName === "bash") {
    const paths = shellReadInspectionPaths(shellCommand(input), cwd);
    return pending.some((candidate) => paths.some((path) => pathMatches(candidate, path)));
  }
  return false;
}
