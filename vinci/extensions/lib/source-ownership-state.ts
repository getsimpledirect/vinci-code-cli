/** Shared dependency-ownership state across isolated Vinci extension loaders. */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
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
    if (character === "|" || (character === "&" && command[index + 1] !== "&")) return undefined;
    if (character === ";") return undefined;
    if (character === "&" && command[index + 1] === "&") {
      const segment = trimAsciiShellWhitespace(command.slice(start, index));
      if (!segment) return undefined;
      segments.push(segment);
      index++;
      start = index + 1;
    }
  }
  if (quote) return undefined;
  const segment = trimAsciiShellWhitespace(command.slice(start));
  if (!segment) return undefined;
  segments.push(segment);
  return segments;
}

interface ParsedShellToken {
  word: string;
  hasUnquotedGlob: boolean;
}

function readAnsiCEscape(text: string, slashIndex: number): { char: string; nextIndex: number } {
  const next = text[slashIndex + 1];
  if (next === undefined) return { char: "\\", nextIndex: slashIndex + 1 };
  const simple: Record<string, string> = {
    a: "\x07",
    b: "\b",
    e: "\x1b",
    E: "\x1b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
    "\\": "\\",
    "'": "'",
    '"': '"',
    "?": "?",
  };
  if (next in simple) return { char: simple[next], nextIndex: slashIndex + 2 };
  if (next >= "0" && next <= "7") {
    const match = /^[0-7]{1,3}/.exec(text.slice(slashIndex + 1));
    const oct = match?.[0] ?? next;
    return {
      char: String.fromCharCode(Number.parseInt(oct, 8) & 0xff),
      nextIndex: slashIndex + 1 + oct.length,
    };
  }
  if (next === "x") {
    const match = /^[0-9a-fA-F]{1,2}/.exec(text.slice(slashIndex + 2));
    if (match) {
      return {
        char: String.fromCodePoint(Number.parseInt(match[0], 16)),
        nextIndex: slashIndex + 2 + match[0].length,
      };
    }
    return { char: "\\x", nextIndex: slashIndex + 2 };
  }
  if (next === "u" || next === "U") {
    const limit = next === "u" ? 4 : 8;
    const match = new RegExp(`^[0-9a-fA-F]{1,${limit}}`).exec(text.slice(slashIndex + 2));
    if (match) {
      const codePoint = Number.parseInt(match[0], 16);
      if (codePoint <= 0x10ffff) {
        return {
          char: String.fromCodePoint(codePoint),
          nextIndex: slashIndex + 2 + match[0].length,
        };
      }
    }
    return { char: `\\${next}`, nextIndex: slashIndex + 2 };
  }
  if (next === "c" && slashIndex + 2 < text.length) {
    const ctrl = text[slashIndex + 2];
    const code = ctrl === "?" ? 0x7f : ctrl.charCodeAt(0) & 0x1f;
    return { char: String.fromCharCode(code), nextIndex: slashIndex + 3 };
  }
  return { char: `\\${next}`, nextIndex: slashIndex + 2 };
}

function parseShellTokens(segment: string): ParsedShellToken[] | undefined {
  const tokens: ParsedShellToken[] = [];
  let token = "";
  let hasUnquotedGlob = false;
  let quote: "'" | '"' | null = null;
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
      } else token += character;
      continue;
    }
    if (character === "$" && index + 1 < segment.length && segment[index + 1] === "'") {
      index += 2;
      while (index < segment.length && segment[index] !== "'") {
        if (segment[index] === "\\") {
          if (index + 1 >= segment.length) return undefined;
          const esc = readAnsiCEscape(segment, index);
          token += esc.char;
          index = esc.nextIndex;
          continue;
        }
        token += segment[index++];
      }
      if (index >= segment.length) return undefined;
      continue;
    }
    if (character === "$" && index + 1 < segment.length && segment[index + 1] === '"') {
      quote = '"';
      index++;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === "\\" && index + 1 < segment.length) {
      const next = segment[++index];
      if (next !== "\n") token += next;
      continue;
    }
    if (character === " " || character === "\t" || character === "\n") {
      if (token) tokens.push({ word: token, hasUnquotedGlob });
      token = "";
      hasUnquotedGlob = false;
      continue;
    }
    if (character === "*" || character === "?" || character === "[") {
      hasUnquotedGlob = true;
    }
    token += character;
  }
  if (quote) return undefined;
  if (token) tokens.push({ word: token, hasUnquotedGlob });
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
  delimiter: string;
  stripLeadingTabs: boolean;
  quoted: boolean;
}

function parseHeredocOperator(
  command: string,
  operatorStart: number,
): { operatorText: string; nextIndex: number; spec: PendingHeredoc } | undefined {
  let cursor = operatorStart + 2;
  let operatorText = "<<";
  let stripLeadingTabs = false;
  let quoted = false;
  if (command[cursor] === "-") {
    stripLeadingTabs = true;
    operatorText += "-";
    cursor++;
  }
  while (cursor < command.length && (command[cursor] === " " || command[cursor] === "\t")) {
    operatorText += command[cursor];
    cursor++;
  }
  let delimiter = "";
  let hasDelimiterToken = false;
  while (cursor < command.length) {
    const ch = command[cursor];
    if (ch === "$" && cursor + 1 < command.length && command[cursor + 1] === "'") {
      quoted = true;
      hasDelimiterToken = true;
      operatorText += "$'";
      cursor += 2;
      while (cursor < command.length && command[cursor] !== "'") {
        if (command[cursor] === "\\") {
          if (cursor + 1 >= command.length) return undefined;
          const esc = readAnsiCEscape(command, cursor);
          operatorText += command.slice(cursor, esc.nextIndex);
          delimiter += esc.char;
          cursor = esc.nextIndex;
          continue;
        }
        operatorText += command[cursor];
        delimiter += command[cursor];
        cursor++;
      }
      if (cursor >= command.length) return undefined;
      operatorText += "'";
      cursor++;
      continue;
    }
    if (ch === "$" && cursor + 1 < command.length && command[cursor + 1] === '"') {
      operatorText += "$";
      cursor++;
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
        operatorText += command[cursor];
        delimiter += command[cursor];
        cursor++;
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
      operatorText += command[cursor] + command[cursor + 1];
      delimiter += command[cursor + 1];
      cursor += 2;
      continue;
    }
    if (/[ \t\n;|&<>()]/.test(active)) break;
    hasDelimiterToken = true;
    operatorText += active;
    delimiter += active;
    cursor++;
  }
  if (!hasDelimiterToken) return undefined;
  return { operatorText, nextIndex: cursor, spec: { delimiter, stripLeadingTabs, quoted } };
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
      if (command[index + 1] === "&") {
        segments.push(command.slice(start, index));
        index++;
        start = index + 1;
        continue;
      }
      if (command[index - 1] !== ">" && command[index - 1] !== "<" && command[index + 1] !== ">") {
        segments.push(command.slice(start, index));
        start = index + 1;
        continue;
      }
    }
    if (ch === "|") {
      segments.push(command.slice(start, index));
      if (command[index + 1] === "|") index++;
      start = index + 1;
      continue;
    }
  }
  if (quote) return undefined;
  segments.push(command.slice(start));
  return segments;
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

  const skipHeredocBodies = (bodyStartIndex: number): number | undefined => {
    let cursor = bodyStartIndex;
    while (pendingHeredocs.length > 0) {
      if (cursor > command.length) return undefined;
      const spec = pendingHeredocs[0];
      let logicalLine = "";
      let finishedAtEof = false;
      while (true) {
        const lineEnd = command.indexOf("\n", cursor);
        const rawLine = lineEnd === -1 ? command.slice(cursor) : command.slice(cursor, lineEnd);
        const line = rawLine;
        const hasNewline = lineEnd !== -1;
        cursor = hasNewline ? lineEnd + 1 : command.length;
        if (hasNewline && !spec.quoted && countPrecedingBackslashes(line, line.length) % 2 === 1) {
          logicalLine += line.slice(0, -1);
          continue;
        }
        logicalLine += line;
        finishedAtEof = !hasNewline;
        break;
      }
      const normalized = spec.stripLeadingTabs ? logicalLine.replace(/^\t+/, "") : logicalLine;
      if (normalized === spec.delimiter) pendingHeredocs.shift();
      if (finishedAtEof) {
        return pendingHeredocs.length === 0 ? command.length : undefined;
      }
    }
    return cursor - 1;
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
    if (ch === "<" && command[index + 1] === "<" && command[index + 2] !== "<" && command[index - 1] !== "<") {
      const parsed = parseHeredocOperator(command, index);
      if (!parsed) return [];
      cleaned += parsed.operatorText;
      pendingHeredocs.push(parsed.spec);
      index = parsed.nextIndex - 1;
      continue;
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
        const resumedIndex = skipHeredocBodies(index + 1);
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
    if (ch === "&" && command[index + 1] === "&") {
      pushItem("&&");
      index++;
      prevOp = "&&";
      continue;
    }
    if (
      ch === "&" &&
      command[index + 1] !== "&" &&
      command[index - 1] !== ">" &&
      command[index - 1] !== "<" &&
      command[index + 1] !== ">"
    ) {
      endStatement(true);
      continue;
    }
    if (ch === "|" && command[index + 1] === "|") {
      pushItem("||");
      index++;
      prevOp = "||";
      continue;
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

function addShellSegmentReadPaths(
  words: readonly string[],
  dirPrefix: string | null,
  cwd: string | undefined,
  addPath: (resolved: string) => void,
  allowSedReads = true,
  tokens?: readonly ParsedShellToken[],
): void {
  const executable = words[0];
  if (executable === "cat") {
    for (const operand of catOperands(words, tokens)) {
      const resolved = resolveShellOperand(dirPrefix, operand, cwd);
      if (resolved) addPath(resolved);
    }
  } else if (executable === "sed") {
    if (!allowSedReads) return;
    const operands = readOnlySedOperands(words, tokens);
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

function completeShellInspectionPaths(
  command: string,
  cwd?: string,
  options?: { allowSedReads?: boolean },
): string[] {
  const paths: string[] = [];
  let dirPrefix: string | null = "";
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

      const tokens = parseShellTokens(segment);
      const words = tokens?.map((entry) => entry.word);
      const firstWord = words?.[0] ?? "";
      if (COMPOUND_OPEN_KEYWORDS.has(firstWord)) {
        compoundDepth++;
        if (/\bcd(?:[ \t\n\r]|$)/.test(segment)) {
          dirPrefix = null;
          compoundTouchedCd = true;
        }
        continue;
      }
      if (COMPOUND_CLOSE_KEYWORDS.has(firstWord)) {
        compoundDepth = Math.max(0, compoundDepth - 1);
        if (compoundDepth === 0 && compoundTouchedCd) {
          dirPrefix = null;
          compoundTouchedCd = false;
        }
        continue;
      }
      if (compoundDepth > 0 || COMPOUND_MID_KEYWORDS.has(firstWord) || firstWord === "!") {
        if (/\bcd(?:[ \t\n\r]|$)/.test(segment)) {
          dirPrefix = null;
          compoundTouchedCd = true;
        }
        continue;
      }

      const isGuaranteedIfOuterExitsZero =
        isLastStatement && !statement.background && !isOrConditional && !hasLaterOrInStatement;

      if (/[|<>`$(){}&]/.test(segment)) {
        if (/\bcd(?:[ \t\n\r]|$)/.test(segment)) {
          dirPrefix = null;
          conditionalCd = isConditionalStatement;
        }
        continue;
      }
      if (!words || words.length === 0) {
        if (/\bcd(?:[ \t\n\r]|$)/.test(segment)) {
          dirPrefix = null;
          conditionalCd = isConditionalStatement;
        }
        continue;
      }
      if (words[0] === "cd") {
        if (!isGuaranteedIfOuterExitsZero || hasUnquotedShellGlob(segment)) {
          dirPrefix = null;
          conditionalCd = isConditionalStatement || !isGuaranteedIfOuterExitsZero;
        } else {
          dirPrefix = nextDirPrefixAfterCd(dirPrefix, words, cwd);
          conditionalCd = isConditionalStatement;
        }
        continue;
      }
      if (words[0] === "exit" || words[0] === "return") {
        if (!statement.background) return paths;
        continue;
      }
      if (!isGuaranteedIfOuterExitsZero) continue;
      addShellSegmentReadPaths(
        words,
        dirPrefix,
        cwd,
        (resolved) => paths.push(resolved),
        options?.allowSedReads ?? true,
        tokens,
      );
    }
    if (inOrBranch || conditionalCd) {
      dirPrefix = null;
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
  let dirPrefix: string | null = "";
  for (const segment of segments) {
    const tokens = parseShellTokens(segment);
    const words = tokens?.map((entry) => entry.word);
    if (!words || words.length === 0) continue;
    if (words[0] === "exit" || words[0] === "return") break;
    if (words[0] === "cd") {
      dirPrefix = hasUnquotedShellGlob(segment) ? null : nextDirPrefixAfterCd(dirPrefix, words, cwd);
      continue;
    }
    addShellSegmentReadPaths(
      words,
      dirPrefix,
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
  options?: { hasStdout?: boolean },
): void {
  // If execution attested zero non-whitespace stdout bytes, output came purely from stderr
  // (e.g. failed cd/cat/sed masked by `; true`) and never inspected any source lines.
  if (options?.hasStdout === false) return;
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
