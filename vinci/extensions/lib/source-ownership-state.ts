/** Shared dependency-ownership state across isolated Vinci extension loaders. */
import { isAbsolute, posix, relative, resolve } from "node:path";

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

const READ_ONLY_SED_SCRIPT =
  /^\s*(?:(?:\d+|\$|\+\d+|\/(?:\\.|[^/\\])+\/)(?:\s*,\s*(?:\d+|\$|\+\d+|\/(?:\\.|[^/\\])+\/))?\s*!?\s*[pq=ln]\s*;?\s*)+$/;

function cleanPath(path: string): string {
  const trimmed = path.replaceAll("\\", "/").trim();
  if (!trimmed) return "";
  const normalized = posix.normalize(trimmed);
  return normalized === "." ? "" : normalized.replace(/^\.\//, "");
}

function normalizeOwnershipPath(rawPath: string, cwd?: string): string {
  const cleaned = cleanPath(rawPath);
  if (!cleaned) return "";
  if (!cwd) return cleaned;
  const resolvedCwd = resolve(cwd);
  const resolvedTarget = resolve(resolvedCwd, cleaned);
  const rel = relative(resolvedCwd, resolvedTarget).replaceAll("\\", "/");
  if (!rel || rel === ".") return "";
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return cleaned;
  return cleanPath(rel);
}

function joinDirPrefix(dirPrefix: string, target: string): string {
  const cleaned = cleanPath(target);
  if (!cleaned) return "";
  if (cleaned.startsWith("/") || !dirPrefix) return cleaned;
  return cleanPath(`${dirPrefix}/${cleaned}`);
}

function inputPath(input: unknown, cwd?: string): string {
  if (!input || typeof input !== "object") return "";
  const value = input as { path?: unknown; file_path?: unknown };
  return normalizeOwnershipPath(String(value.path ?? value.file_path ?? ""), cwd);
}

function shellCommand(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  return String((input as { command?: unknown }).command ?? "");
}

function pathMatches(candidate: string, inspected: string): boolean {
  return Boolean(candidate) && inspected === candidate;
}

function isShellCommentStart(text: string, index: number): boolean {
  return index === 0 || /[\s;|&(){}]/.test(text[index - 1]);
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
      character === "\n" ||
      character === "(" ||
      character === ")" ||
      character === "{" ||
      character === "}"
    ) {
      return undefined;
    }
    if (character === "#" && isShellCommentStart(command, index)) {
      const segment = command.slice(start, index).trim();
      if (!segment) return undefined;
      segments.push(segment);
      return segments;
    }
    if (character === "|" || (character === "&" && command[index + 1] !== "&")) return undefined;
    if (character === ";") return undefined;
    if (character === "&" && command[index + 1] === "&") {
      const segment = command.slice(start, index).trim();
      if (!segment) return undefined;
      segments.push(segment);
      index++;
      start = index + 1;
    }
  }
  if (quote) return undefined;
  const segment = command.slice(start).trim();
  if (!segment) return undefined;
  segments.push(segment);
  return segments;
}

function shellWords(segment: string): string[] | undefined {
  const words: string[] = [];
  let token = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < segment.length; index++) {
    const character = segment[index];
    if (quote) {
      if (character === quote) quote = null;
      else if (character === "\\" && quote === '"' && index + 1 < segment.length && '$`"\\'.includes(segment[index + 1])) {
        token += segment[++index];
      } else token += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === "\\" && index + 1 < segment.length) {
      token += segment[++index];
      continue;
    }
    if (/\s/.test(character)) {
      if (token) words.push(token);
      token = "";
      continue;
    }
    token += character;
  }
  if (quote) return undefined;
  if (token) words.push(token);
  return words;
}

function readOnlySedOperands(words: readonly string[]): string[] | undefined {
  let quiet = false;
  let endOfOptions = false;
  const scripts: string[] = [];
  const operands: string[] = [];
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (endOfOptions) {
      operands.push(word);
      continue;
    }
    if (word === "--") {
      endOfOptions = true;
      continue;
    }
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
  }
  if (!quiet) return undefined;
  if (scripts.length === 0) {
    const first = operands.shift();
    if (!first) return undefined;
    scripts.push(first);
  }
  if (operands.length === 0) return undefined;
  if (!scripts.every((script) => READ_ONLY_SED_SCRIPT.test(script))) return undefined;
  return operands;
}

function nextDirPrefixAfterCd(dirPrefix: string | null, words: readonly string[]): string | null {
  const target =
    words.length === 2 && !words[1].startsWith("-")
      ? words[1]
      : words.length === 3 && words[1] === "--" && words[2] !== "-"
        ? words[2]
        : "";
  if (!target || target === "-" || target.startsWith("~")) return null;
  const next = target.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!next || next === ".") return dirPrefix;
  if (next.startsWith("/")) return cleanPath(next);
  if (dirPrefix === null) return null;
  return joinDirPrefix(dirPrefix, next);
}

function catOperands(words: readonly string[]): string[] {
  const operands: string[] = [];
  let endOfOptions = false;
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (!endOfOptions && word === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && word.startsWith("-")) continue;
    if (!word || word === "-") continue;
    operands.push(word);
  }
  return operands;
}

function resolveShellOperand(dirPrefix: string | null, operand: string, cwd?: string): string {
  const cleaned = cleanPath(operand);
  if (!cleaned) return "";
  if (cleaned.startsWith("/")) return normalizeOwnershipPath(cleaned, cwd);
  if (dirPrefix === null) return "";
  return normalizeOwnershipPath(joinDirPrefix(dirPrefix, cleaned), cwd);
}

interface FallbackShellItem {
  prevOp: "&&" | "||" | null;
  segment: string;
}

function splitFallbackShellStatements(command: string): FallbackShellItem[][] {
  const statements: FallbackShellItem[][] = [];
  let currentStatement: FallbackShellItem[] = [];
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  let braceDepth = 0;
  let cleaned = "";
  let prevOp: "&&" | "||" | null = null;
  let pendingLineContinuationOp: "&&" | "||" | null = null;

  const pushItem = (nextOp: "&&" | "||" | null) => {
    const segment = cleaned.trim();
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

  const endStatement = () => {
    pushItem(null);
    if (currentStatement.length > 0) {
      statements.push(currentStatement);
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
      cleaned += ch;
      if (ch === "\\") {
        if (index + 1 < command.length) cleaned += command[++index];
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\") {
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
    if (parenDepth > 0 || braceDepth > 0) {
      cleaned += ch;
      continue;
    }
    if (ch === ";") {
      endStatement();
      continue;
    }
    if (ch === "\n") {
      if (cleaned.trim() === "" && (prevOp !== null || pendingLineContinuationOp !== null)) {
        pendingLineContinuationOp = pendingLineContinuationOp ?? prevOp;
        prevOp = null;
      } else {
        endStatement();
      }
      continue;
    }
    if (ch === "&" && command[index + 1] === "&") {
      pushItem("&&");
      index++;
      prevOp = "&&";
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
  endStatement();
  return statements;
}

function addShellSegmentReadPaths(
  words: readonly string[],
  dirPrefix: string | null,
  cwd: string | undefined,
  addPath: (resolved: string) => void,
): void {
  const executable = words[0];
  if (executable === "cat") {
    for (const operand of catOperands(words)) {
      const resolved = resolveShellOperand(dirPrefix, operand, cwd);
      if (resolved) addPath(resolved);
    }
  } else if (executable === "sed") {
    const operands = readOnlySedOperands(words);
    if (!operands) return;
    for (const operand of operands) {
      if (!operand || operand === "-") continue;
      const resolved = resolveShellOperand(dirPrefix, operand, cwd);
      if (resolved) addPath(resolved);
    }
  }
}

function completeShellInspectionPaths(command: string, cwd?: string): string[] {
  const paths: string[] = [];
  let dirPrefix: string | null = "";
  const statements = splitFallbackShellStatements(command);
  for (let stmtIndex = 0; stmtIndex < statements.length; stmtIndex++) {
    const statement = statements[stmtIndex];
    const isLastStatement = stmtIndex === statements.length - 1;
    let inOrBranch = false;
    let conditionalCd = false;

    for (let itemIndex = 0; itemIndex < statement.length; itemIndex++) {
      const { prevOp, segment } = statement[itemIndex];
      if (prevOp === "||") inOrBranch = true;
      const isOrConditional = inOrBranch || prevOp === "||";
      const isAndConditional = prevOp === "&&";
      const isConditionalStatement = isOrConditional || isAndConditional;
      const hasLaterOrInStatement = statement.slice(itemIndex + 1).some((later) => later.prevOp === "||");
      const isGuaranteedIfOuterExitsZero = !isOrConditional && (!isAndConditional || (isLastStatement && !hasLaterOrInStatement));

      if (/[|<>`$(){}]/.test(segment)) {
        if (/\bcd(?:\s|$)/.test(segment)) {
          dirPrefix = null;
          conditionalCd = isConditionalStatement;
        }
        continue;
      }
      const words = shellWords(segment);
      if (!words || words.length === 0) {
        if (/\bcd(?:\s|$)/.test(segment)) {
          dirPrefix = null;
          conditionalCd = isConditionalStatement;
        }
        continue;
      }
      if (words[0] === "cd") {
        if (isOrConditional) {
          dirPrefix = null;
          conditionalCd = true;
        } else {
          dirPrefix = nextDirPrefixAfterCd(dirPrefix, words);
          conditionalCd = isConditionalStatement;
        }
        continue;
      }
      if (!isGuaranteedIfOuterExitsZero) continue;
      addShellSegmentReadPaths(words, dirPrefix, cwd, (resolved) => paths.push(resolved));
    }
    if (inOrBranch || conditionalCd) {
      dirPrefix = null;
    }
  }
  return paths;
}

function shellReadInspectionPaths(command: string, cwd?: string): string[] {
  const segments = safeAndChainSegments(command);
  if (!segments) return Array.from(new Set<string>(completeShellInspectionPaths(command, cwd)));
  const paths = new Set<string>();
  let dirPrefix: string | null = "";
  for (const segment of segments) {
    const words = shellWords(segment);
    if (!words || words.length === 0) continue;
    if (words[0] === "cd") {
      dirPrefix = nextDirPrefixAfterCd(dirPrefix, words);
      continue;
    }
    addShellSegmentReadPaths(words, dirPrefix, cwd, (resolved) => paths.add(resolved));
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
  const inspected = normalizeOwnershipPath(path, cwd);
  if (!inspected) return;
  store.successfulFileInspections.push(inspected);
  if (store.successfulFileInspections.length > 24) store.successfulFileInspections.shift();
  for (const candidate of store.candidates) {
    if (pathMatches(candidate, inspected)) store.inspected.add(candidate);
  }
}

export function recordVinciSourceShellInspection(command: string, cwd?: string): void {
  for (const inspected of shellReadInspectionPaths(command, cwd)) {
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
