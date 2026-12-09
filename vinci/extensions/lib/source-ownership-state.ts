/** Shared dependency-ownership state across isolated Vinci extension loaders. */
import { posix } from "node:path";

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

function joinDirPrefix(dirPrefix: string, target: string): string {
  const cleaned = cleanPath(target);
  if (!cleaned) return "";
  if (cleaned.startsWith("/") || !dirPrefix) return cleaned;
  return cleanPath(`${dirPrefix}/${cleaned}`);
}

function inputPath(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const value = input as { path?: unknown; file_path?: unknown };
  return cleanPath(String(value.path ?? value.file_path ?? ""));
}

function shellCommand(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  return String((input as { command?: unknown }).command ?? "");
}

function pathMatches(candidate: string, inspected: string): boolean {
  return inspected === candidate || inspected.endsWith(`/${candidate}`);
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
    if (character === "`" || character === "$" || character === "<" || character === ">" || character === "\n") {
      return undefined;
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

function completeShellInspectionPaths(command: string): string[] {
  const paths: string[] = [];
  for (const segment of command.replaceAll("\\", "/").split(/&&|\|\||[;\n]/)) {
    if (/[|<>]/.test(segment)) continue;
    const match = segment.match(/(?:^|\s)cat\s+(?:--\s+)?([^\s]+)/);
    if (!match) continue;
    const path = cleanPath(match[1].replace(/^(['"])(.*)\1$/, "$2"));
    if (path) paths.push(path);
  }
  return paths;
}

function shellReadInspectionPaths(command: string): string[] {
  const paths = new Set<string>(completeShellInspectionPaths(command));
  const segments = safeAndChainSegments(command);
  if (!segments) return Array.from(paths);
  let dirPrefix = "";
  for (const segment of segments) {
    const words = shellWords(segment);
    if (!words || words.length === 0) continue;
    const executable = words[0];
    if (executable === "cd") {
      const target =
        words.length === 2 && !words[1].startsWith("-")
          ? words[1]
          : words.length === 3 && words[1] === "--" && words[2] !== "-"
            ? words[2]
            : "";
      if (target) {
        const next = target.replaceAll("\\", "/").replace(/\/+$/, "");
        if (next && next !== "." && next !== "-") {
          dirPrefix = next.startsWith("/") ? cleanPath(next) : joinDirPrefix(dirPrefix, next);
        }
      }
      continue;
    }
    if (executable === "sed") {
      const operands = readOnlySedOperands(words);
      if (!operands) continue;
      for (const operand of operands) {
        if (!operand || operand === "-") continue;
        const resolved = joinDirPrefix(dirPrefix, operand);
        if (resolved) paths.add(resolved);
      }
      continue;
    }
    if (executable === "cat" && dirPrefix) {
      let endOfOptions = false;
      for (let index = 1; index < words.length; index++) {
        const word = words[index];
        if (!endOfOptions && word === "--") {
          endOfOptions = true;
          continue;
        }
        if (!endOfOptions && word.startsWith("-")) continue;
        if (!word || word === "-") continue;
        const resolved = joinDirPrefix(dirPrefix, word);
        if (resolved) paths.add(resolved);
      }
    }
  }
  return Array.from(paths);
}

export function resetVinciSourceOwnership(): void {
  store.candidates.clear();
  store.inspected.clear();
  store.successfulFileInspections.length = 0;
  store.successfulShellInspectionPaths.length = 0;
}

export function addVinciSourceOwnershipCandidates(paths: readonly string[]): void {
  for (const rawPath of paths) {
    const path = cleanPath(rawPath);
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

export function recordVinciSourceInspection(path: string): void {
  const inspected = cleanPath(path);
  if (!inspected) return;
  store.successfulFileInspections.push(inspected);
  if (store.successfulFileInspections.length > 24) store.successfulFileInspections.shift();
  for (const candidate of store.candidates) {
    if (pathMatches(candidate, inspected)) store.inspected.add(candidate);
  }
}

export function recordVinciSourceShellInspection(command: string): void {
  for (const inspected of shellReadInspectionPaths(command)) {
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
export function isPendingVinciSourceOwnershipInspection(toolName: string, input: unknown): boolean {
  const pending = pendingVinciSourceOwnershipPaths();
  if (toolName === "read") {
    const path = inputPath(input);
    return pending.some((candidate) => pathMatches(candidate, path));
  }
  if (toolName === "bash") {
    const paths = shellReadInspectionPaths(shellCommand(input));
    return pending.some((candidate) => paths.some((path) => pathMatches(candidate, path)));
  }
  return false;
}
