/**
 * CLI-151: the two decisions behind a git checkpoint.
 *
 * 1. Did the user ask for a commit? A word match read "Do not commit anything" and "Add push
 *    notifications" as a yes, which removed the question that protects the user.
 * 2. Which files would this add take? Judged by asking git, not by the spelling of the command:
 *    `git add ./` or a folder name can stage an un-ignored .env exactly as `git add .` does.
 *
 * Both fail towards the question. A request that is not understood costs the user one prompt.
 */
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import type { LocalGitCommand } from "./unattended.ts";

// ── 1. The request ─────────────────────────────────────────────────────────────────────────────

const CHECKPOINT_WORD =
  /\b(?:git\s+add|save\s+(?:a\s+)?(?:git\s+)?checkpoint|(?:git\s+)?(?:commits?|committing|stage|staging|push|pushing))\b/gi;

/** The same words with another meaning, judged from the word onwards. */
const OTHER_MEANING = [
  /^(?:git\s+)?(?:commits?|push|stage)\s+(?:fail\w*|is|was|are|were|does|doesn|did|broke|breaks|returns?|errors?|gives|gave|buttons?|links?|handlers?|events?)\b/i,
  /^commits?\s+(?:messages?|history|hash(?:es)?|hooks?|logs?|ids?|shas?|graph|list|range|authors?|template|(?:the\s+|a\s+|each\s+)?(?:db\s+|database\s+)?transactions?|offsets?|[0-9a-f]{7,40}\b)/i,
  /^push(?:ing)?\s[^,]{0,60}\b(?:docker|images?|containers?|registry|packages?|npm|production|staging|testflight|store)\b/i,
  /^(?:stage|staging)\s+(?:the\s+|a\s+)?(?:deployment|rollout|release|environment|demo|scene)\b/i,
  /^push(?:ing)?\s+(?:notifications?|buttons?|services?|apis?|tokens?|messages?|alerts?|subscriptions?|providers?|back)\b/i,
  /^push(?:ing)?\s[^,]*(?:\b(?:button|array|stack|queue|onto)\b|\b(?:left|right|down)\s*(?:$|[.,]|by\b|\d))/i,
  // A feature with that name: "implement commit and push in the UI".
  /^(?:commit|push|stage)\s+(?:(?:and|or)\s+(?:commit|push|stage)\s+)?(?:(?:in|to|into|on)\s+(?:the|our|my)\s+(?:ui|app|menu|sidebar|toolbar|editor|page|screen|cli)|features?|functionality|support|dialogs?|views?|pages?|screens?|panels?|flows?|actions?)\b/i,
  /^(?:stage|staging)\s+(?![\w-]+[./]\w)(?:\d|one\b|two\b|three\b|four\b|manager|env|servers?\b|sites?\b|urls?\b|database|db\b|deploy|branch|cluster|build|director)/i,
];

/** A sentence that asks about a commit instead of asking for one. */
const ASKS_ABOUT = /^(?:how|what|why|when|where|which|who|did|does|do\s+(?:you|we|i)|is|are|was|were|has|have|should)\b[^?]*\?|\bhow\s+(?:to|do|does|git)\b/i;

/** Coordinated with something being built: "write a script to build and push images". */
const DESCRIBES_CODE =
  /\b(?:add|write|create|build|make|implement)\s[^,]*\b(?:script|function|command|button|tool|job|action|workflow|code|way|method|endpoint|helper|bot|hook|feature|option)\s+(?:to|that|which)\s[^,]*$/i;
/** ...but "add a function to parse dates and commit it" ends with an instruction. */
const COMMITS_THE_WORK = /^commit\s*(?:$|[.!,]|(?:it|this|everything)\b)/i;

/** "Implement commit and push": the words name what is built. */
const BUILDS_IT = /\b(?:implement|support|design|build|develop|show|display|enable|disable)\s+(?:(?:git|the|a)\s+)*(?:(?:commit|push|stage)\s*(?:,|and|or)\s*)*$/i;

/** "I need to commit; fix the lint first", "then I'll commit", "let me do the commit": the user speaks of their own commit. */
const USER_COMMITS = /\b(?:let\s+me|(?:i|we)(?:'ll|'d|\s+will|\s+would))\s+(?:(?!you\b)\w+\s+){0,4}$|\b(?:i|we)(?:'m|'ll|'d|\s+am|\s+are|\s+will|\s+would)?\s+(?:\w+\s+)?(?:need|want|like|have|going|plan|ready|about|able)\s+to\s+$/i;

/** What may stand right before the word when it is an instruction. */
const INSTRUCTION_LEAD =
  /(?:^|^(?:yes|ok|okay|sure|great|good)\s|[,:(]|\b(?:and|but|then|also|please|now|just|finally|always|so|run|let'?s|(?:can|could|would|will)\s+you|you\s+(?:can|may|should|must)|we\s+(?:can|should)|(?:you|sure|remember|ready|free|ok|okay|like|want|need|proceed)\s+to)\s)\s*$/i;

/** "When the tests pass commit it", but not "the last green commit". */
const AFTER_A_CONDITION =
  /\b(?:pass|passes|passed|done|finished|works)\s+$|(?<!\b(?:the|a|an|last|first|latest|previous|this|that|each|every)\s+(?:\w+\s+)?)\b(?:green|working|ready|complete|completed|fixed)\s+$/i;

/** "make a commit", "in two commits", "amend the last commit". */
const COMMIT_NOUN_LEAD =
  /\b(?:(?:make|create|do|write|land|add)\s+(?:(?:a|an|one|the|two|three|\d+|separate|small|single|atomic|new|local|git|final|initial|first|clean|signed|conventional|proper|good|quick|simple|annotated|descriptive|meaningful|checkpoint|follow-?up|wip)\s+)*|(?:in|with|into)\s+(?:(?:a|one|its\s+own|two|three|\d+|separate|small|single|atomic)\s+)+|(?:amend|squash|reword)\s[^,]*)$/i;

/** "in two commits" is an order only with work before it: "split this into", not "review the changes in". */
const WORK_FOR_COMMITS =
  /(?:^|[,:(]\s*|\b(?:and|then|please|you)\s+)(?:split|make|create|do|land|put|break|divide|group|organi[sz]e|save|ship|submit|deliver|fix|implement|finish|write|add|commit|squash)\b/i;

/** An order not to do something. "tests that don't pass" describes, so a subject before it is needed. */
const ORDER_NOT_TO =
  /(?:^|[,:(]\s*|\b(?:and|but|please|or|also|just|you|then|so|should|must)\s+)(?:do\s+not|don'?t|didn'?t|never|not|cannot|can'?t|should\s*n'?o?t|must\s*n'?o?t)[\s,]|\bi\s+(?:do\s+not|don'?t)\s+(?:want|need|think)\s/i;

/** Words that turn only the commit right after them into a no. */
const NOT_THIS =
  /\b(?:stop|skip|avoid|refrain\s+from|hold\s+off(?:\s+on)?|without|no|not(?:\s+to)?|nor|never(?:\s+to)?|no\s+need\s+(?:to|for)|instead\s+of|rather\s+than)\s+(?:(?:any|the|a|further|more|doing|making|creating)\s+)*(?:\w+ing\s+(?:or|and|nor)\s+)?$/i;

/** "Prohibited: commit", "you are not allowed to commit", "do everything but commit". */
const FORBIDDEN =
  /\b(?:prohibited|forbidden|banned|disallowed|off[- ]limits|not\s+(?:allowed|permitted))\s*(?::[^.]*|(?:from|to)\s+)$|\b(?:everything|anything|all)\s+(?:else\s+)?but\s+$/i;
const FORBIDDEN_AFTER = /^\s+(?:is|are)\s+(?:prohibited|forbidden|banned|disallowed|off[- ]limits|not\s+(?:allowed|permitted|ok|okay))\b/i;

const ASK_FIRST = /\b(?:ask|check\s+with|confirm|approval|permission|tell\s+me|show\s+me|wait)\b[^,]*\bbefore\s+(?:you\s+)?$/i;

/** After an order not to, one of these starts a new instruction. A plain comma does not: "do not edit, commit or push". */
const NEW_INSTRUCTION = /\bbut\b|,\s*(?:and\s+)?(?:then|just|instead|now)\b/gi;

/** A no about one file, a branch or a condition leaves a clear "commit" elsewhere standing. */
const LIMITED_NO =
  /^\s+(?:(?:directly\s+)?to\s+\S|if\b|(?:the\s+|your\s+|my\s+|any\s+)?(?:[\w~*./-]*\.\w[\w*.-]*|[\w-]+\/\S*|node_modules|secrets?|credentials?|lock\s?files?|generated|build\s+(?:output|files?))(?=$|[\s,)]))/i;

const LEFT_UNCOMMITTED = /\b(?:leave|keep)\b[^,]{0,120}\b(?:uncommitted|unstaged)\b|\bnothing\b[^,]{0,120}\b(?:committed|staged)\b/i;

/** "Commit nothing yet", "commit later", "commit only when I say so": the no comes after the word. */
const NO_AFTER = /^[^.!?]{0,60}\bnot\s+(?:now|yet)\s*(?=$|[,.!?])|^\s+(?:nothing|none|no\s|(?:(?:it|this|that|them)\s+)?later\b|[^,.]{0,60}(?:\b(?:if|when|after|once|until|unless)\s+i\b|\bmy\s+(?:\w+\s+)?(?:approval|permission|ok|okay|consent|confirmation|review|go)\b))/i;

/** Asks for words, not for work: "Explain staging and push", "Explain the changes in two commits". */
const ASKS_FOR_WORDS =
  /^(?:please\s+|(?:can|could|would|will)\s+you\s+)?(?:explain|describe|compare|clarify|discuss|define|outline|summari[sz]e|teach|tell|show|list|find|count|document)\b/i;
/** ...unless the commit is a step of its own. */
const OWN_STEP = /\bthen\s+$/i;
const COMMITS_WHAT_WAS_DONE = /^\s+(?:it|this|them|everything|(?:the|my|your)\s+(?:changes?|fix|work))\b/i;

/** "Do not:" above a list is a no for every line of the list. */
function spreadListNo(request: string): string {
  let no = false;
  return request
    .split("\n")
    .map((line) => {
      const item = /^\s*(?:[-*\u2022]|\d+[.)])\s+(.*)$/.exec(line)?.[1];
      if (no && item !== undefined) return `do not ${item}`;
      if (line.trim()) no = /\b(?:do\s+not|don['\u2019]?t|never|avoid|not\s+allowed|prohibited|forbidden)\s*:\s*$/i.test(line);
      return line;
    })
    .join("\n");
}

function requestSentences(request: string): string[] {
  return spreadListNo(request)
    .replace(/[\u2018\u2019]/g, "'")
    // "Commit? No.", "Commit: no" and "Commit it? I'd rather you didn't."
    .replace(/\b(commit|committing|stage|staging)(?:\s+(?:it|this|that|them))?\s*[?:=]\s*(?:never|nope|nah|not|(?:(?:i'd|i\s+would)\s+)?rather\s+(?:not|you\s+(?:didn't|don't|did\s+not))|(?:please|better|maybe|probably|actually)\s+(?:not|no|don't)|don't(?=\s*(?:$|[.!,\n]))|no(?!\s+(?:rush|hurry|problem|pressure|worries)))\b/gi, "do not $1")
    .replace(/```[\s\S]*?(?:```|$)/g, "\n")
    .replace(/`(git\s+(?:add|commit|push|stage)\b[^`\n]*)`/gi, "$1")
    .replace(/`[^`\n]*`|"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g, " quoted ")
    .replace(/\b(add|commit|stage|push)\s*\/\s*(?=(?:commit|stage|push)\b)/gi, "$1 and ")
    .replace(/\b(?:do\s+not|don'?t|never)\s+(?:forget|hesitate|fail)\s+to\b/gi, "please")
    .replace(/\b(?:do\s+not|don'?t)\s+(?:worry|bother)\b[^,.;!?\n]*,?/gi, "")
    .split(/(?<=[.!?])\s+|[;\n]+/)
    .map((sentence) => sentence.replace(/^[\s\-*\u2022>]*(?:\d+[.)]\s+)?/, "").trim())
    .filter(Boolean);
}

/**
 * True only when the request asks for staging, a commit or a push. A push counts because it needs a
 * commit first. An order not to commit wins over everything else in the message.
 */
export function requestAsksForCheckpoint(request: string): boolean {
  return verdict(request, CHECKPOINT_WORD) === "yes";
}

/** Git actions other than add and commit that make a commit or a tag object, and the user's words for each. */
const MORE_COMMITS = new Map<string, RegExp | null>([
  ["merge", /\bmerge\b/gi],
  ["cherry-pick", /\b(?:cherry[- ]?pick|backport)\b/gi],
  ["revert", /\b(?:revert|undo|roll\s+back)\b/gi],
  ["rebase", /\b(?:rebase|squash)\b/gi],
  ["am", /\bapply\b/gi],
  ["tag", /\btag\b/gi],
  ["notes", /\bgit\s+notes?\b/gi],
  ["commit-tree", null],
]);
const FINISHES_IT = /\b(?:continue|finish|complete|resolve)\b(?=[^.!?\n]*\b(?:merge|rebase|cherry-?pick|revert|conflicts?)\b)/gi;
/** "Merge conflicts are not shown" and "the undo button" name a thing. */
const ACTION_AS_NOUN = /^\s+(?:conflicts?|requests?|queues?|sort|buttons?|lists?|names?|fields?|inputs?|support|features?|handlers?|fails?|is|was|does)\b/i;

/** True when the request asks for this merge, rebase, revert and so on, and does not rule out a commit. */
export function requestAsksForGitAction(request: string, git: LocalGitCommand): boolean {
  const words = MORE_COMMITS.get(git.subcommand);
  if (!words || verdict(request, CHECKPOINT_WORD) === "no") return false;
  return verdict(request, words) === "yes" || (git.args.includes("--continue") && verdict(request, FINISHES_IT) === "yes");
}

/** True when the command stages files or makes a commit or a tag object. A dry run or an `--abort` does not. */
export function makesCheckpoint(git: LocalGitCommand): boolean {
  if (isAdd(git) || git.subcommand === "commit") {
    return !isDryRun(git, stageArgs(git));
  }
  if (!MORE_COMMITS.has(git.subcommand)) return false;
  const dashes = git.args.indexOf("--");
  const options = (dashes === -1 ? git.args : git.args.slice(0, dashes)).filter((arg) => arg.startsWith("-"));
  const has = (pattern: RegExp) => options.some((option) => pattern.test(option));
  switch (git.subcommand) {
    case "commit-tree":
      return true;
    case "tag":
      return has(/^-[a-z]*[asumF]|^--(?:annotate|sign|local-user|message|file)\b/) && !has(/^-[dlvn]|^--(?:delete|list|verify)\b/);
    case "notes":
      return /^(?:add|append|copy|edit|merge|remove)$/.test((git.args[0] === "--ref" ? git.args.slice(2) : git.args).find((arg) => !arg.startsWith("-")) ?? "");
    case "merge":
      return !has(/^--(?:abort|quit|no-commit|squash|ff-only)$/);
    case "cherry-pick":
    case "revert":
      return !has(/^(?:-n|--(?:abort|quit|no-commit))$/);
    default:
      return !has(/^--(?:abort|quit|edit-todo|show-current-patch(?:=.*)?)$/);
  }
}

type Verdict = "yes" | "no" | "unclear";

function verdict(request: string, words: RegExp): Verdict {
  // A wrapped line can part "do not" from "commit", so a no is looked for with the lines joined as well.
  const joined = request.replace(/([^\s.!?:;])[ \t]*\r?\n[ \t]*(?=[a-z])/g, "$1 ");
  if (joined !== request && judgeRequest(joined, words) === "no") return "no";
  return judgeRequest(request, words);
}

function judgeRequest(request: string, words: RegExp): Verdict {
  let asked = false;
  for (const sentence of requestSentences(request)) {
    if (LEFT_UNCOMMITTED.test(sentence)) return "no";
    const asksAbout = ASKS_ABOUT.test(sentence);
    const asksForWords = ASKS_FOR_WORDS.test(sentence);
    for (const match of sentence.matchAll(words)) {
      const start = match.index;
      const end = start + match[0].length;
      // Part of a name: pre-commit, push-service, commit.ts, src/stage.
      if (/[\w./@-]/.test(sentence.charAt(start - 1)) || /^(?:[-/_]\w|\.\w)/.test(sentence.slice(end))) continue;
      const before = sentence.slice(Math.max(0, start - 600), start);
      const after = sentence.slice(end, end + 200);
      const word = match[0].toLowerCase();

      const scope = before.slice([...before.matchAll(NEW_INSTRUCTION)].at(-1)?.index ?? 0);
      if (ORDER_NOT_TO.test(scope) || NOT_THIS.test(before) || ASK_FIRST.test(before) || NO_AFTER.test(after) || FORBIDDEN.test(before) || FORBIDDEN_AFTER.test(after)) {
        if (!/push/.test(word) && !LIMITED_NO.test(after)) return "no";
        continue;
      }
      if (OTHER_MEANING.some((pattern) => pattern.test(match[0] + after)) || BUILDS_IT.test(before) || USER_COMMITS.test(before)) continue;
      if (words !== CHECKPOINT_WORD && ACTION_AS_NOUN.test(after)) continue;
      if (asksForWords && !OWN_STEP.test(before) && !COMMITS_WHAT_WAS_DONE.test(after)) continue;
      if (asksAbout || (DESCRIBES_CODE.test(before) && !COMMITS_THE_WORK.test(match[0] + after))) continue;
      if (/ing$/.test(word)) {
        asked ||= before.trim() === "" && /^\s+(?:this|it|these|everything|all)\b/i.test(after) && !/\b(?:fail\w*|error\w*|doesn'?t|gives)\b/i.test(after);
      } else if (/(?:commits?|tag|merge|rebase|revert|notes?)$/.test(word) && COMMIT_NOUN_LEAD.test(before)) {
        const lead = COMMIT_NOUN_LEAD.exec(before)?.[0] ?? "";
        asked ||= !/^(?:in|with|into)\b/i.test(lead) || (WORK_FOR_COMMITS.test(before) && !/\b(?:that|which|where|when)\b/i.test(before));
      } else if (word !== "commits") {
        asked ||= INSTRUCTION_LEAD.test(before) || AFTER_A_CONDITION.test(before);
      }
    }
  }
  return asked ? "yes" : "unclear";
}

// ── 2. The files ───────────────────────────────────────────────────────────────────────────────

const COMMIT_VALUE_LETTERS = "mFCct";
const COMMIT_VALUE_OPTIONS = new Set([
  "--message", "--file", "--reuse-message", "--reedit-message", "--template", "--author", "--date", "--cleanup", "--fixup", "--squash", "--trailer",
]);

const ADD_OPTIONS = [
  "--all", "--chmod", "--dry-run", "--edit", "--force", "--ignore-errors", "--ignore-missing", "--ignore-removal", "--intent-to-add", "--interactive",
  "--no-all", "--no-dry-run", "--no-ignore-removal", "--patch", "--pathspec-file-nul", "--pathspec-from-file", "--refresh", "--renormalize", "--sparse", "--update", "--verbose",
];
const COMMIT_OPTIONS = [
  ...COMMIT_VALUE_OPTIONS, "--all", "--allow-empty", "--allow-empty-message", "--amend", "--dry-run", "--edit", "--include", "--interactive", "--no-dry-run", "--no-edit",
  "--no-verify", "--only", "--patch", "--pathspec-file-nul", "--pathspec-from-file", "--quiet", "--reset-author", "--signoff", "--status", "--verbose",
];

/** Git takes any clear start of a long option: `--upd` is `--update`. */
function fullOption(option: string, known: readonly string[]): string {
  if (known.includes(option)) return option;
  const matches = known.filter((name) => name.startsWith(option));
  return matches.length === 1 ? matches[0] : option;
}

type StageArgs = { paths: string[]; short: string; long: Set<string> };

function isAdd(git: LocalGitCommand): boolean {
  return git.subcommand === "add" || git.subcommand === "stage";
}

/** `--no-dry-run` takes a dry run back. Git goes by the last of them; here one anywhere makes it a real run. */
function isDryRun(git: LocalGitCommand, { short, long }: StageArgs): boolean {
  return (long.has("--dry-run") || (isAdd(git) && short.includes("n"))) && !long.has("--no-dry-run");
}

function stageArgs(git: LocalGitCommand): StageArgs {
  const paths: string[] = [];
  const long = new Set<string>();
  let short = "";
  for (let i = 0; i < git.args.length; i++) {
    const arg = git.args[i];
    if (arg === "--") {
      paths.push(...git.args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const name = fullOption(arg.split("=")[0], isAdd(git) ? ADD_OPTIONS : COMMIT_OPTIONS);
      long.add(name);
      if (!arg.includes("=") && (name === "--pathspec-from-file" || (!isAdd(git) && COMMIT_VALUE_OPTIONS.has(name)))) i++;
    } else if (/^-./.test(arg)) {
      for (let j = 1; j < arg.length; j++) {
        short += arg[j];
        if (!isAdd(git) && /[Su]/.test(arg[j])) break; // the rest is an attached value: -Skey, -uall
        if (!isAdd(git) && COMMIT_VALUE_LETTERS.includes(arg[j])) {
          if (j === arg.length - 1) i++; // the value is the next word
          break;
        }
      }
    } else {
      paths.push(arg);
    }
  }
  return { paths, short, long };
}

/** The folder git runs in, or null when the command moves the repository in a way not followed here. */
function gitDirectory(git: LocalGitCommand, cwd: string): string | null {
  let directory = cwd;
  for (const option of git.globals) {
    const moved = /^-C\s*(.+)$/.exec(option)?.[1];
    if (moved !== undefined) {
      if (/[$`~]/.test(moved)) return null;
      directory = resolve(directory, moved);
    } else if (/^--(?:git-dir|work-tree|namespace)\b/.test(option)) {
      return null;
    }
  }
  return directory;
}

function isWholeTree(path: string, directory: string | null): boolean {
  if (/^\$\{?PWD\}?\/?$/.test(path)) return true;
  const plain = path.replace(/^:(?:\/|\([^)]*\)|$)/, "./").replace(/^\.\/(?=\*)/, "");
  if (/^(?:\.?\/)*\*{1,2}(?:\/\*{1,2})*$/.test(plain)) return true;
  if (/[*?[$`]/.test(plain)) return false;
  if (directory === null) return /^[./]*$/.test(plain);
  const target = resolve(directory, plain);
  return target === directory || directory.startsWith(target.endsWith(sep) ? target : target + sep);
}

/** True when the command stages everything, in any spelling: `.`, `./`, `:/`, `-A`, `src .`, `commit --all`. */
export function stagesWholeTree(git: LocalGitCommand, cwd: string): boolean {
  const { paths, short, long } = stageArgs(git);
  if (!isAdd(git) && git.subcommand !== "commit") return false;
  if (!isAdd(git) && (short.includes("a") || long.has("--all"))) return true;
  if (isAdd(git) && (short.includes("A") || long.has("--all") || long.has("--no-ignore-removal"))) return true;
  const included = paths.filter((path) => !/^:(?:\/?[!^]|\([^)]*\bexclude\b[^)]*\))/.test(path));
  if (paths.length > 0 && included.length === 0) return true; // only exclusions: everything else
  const directory = gitDirectory(git, cwd);
  return included.some((path) => isWholeTree(path, directory));
}

export type StagedSecrets = {
  /** Files with a secret-looking name that the command would, or may, take. */
  files: string[];
  /** True when git could not say exactly which files the command takes. */
  unsure: boolean;
};

function listFiles(directory: string, options: string[], paths: string[]): string[] | null {
  try {
    // ls-files only reads: no index lock. The file watcher setting is off because it can name a program to run.
    return execFileSync("git", ["-c", "core.fsmonitor=false", "ls-files", "-z", ...options, "--", ...paths], {
      cwd: directory,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      maxBuffer: 32 * 1024 * 1024,
    })
      .toString()
      .split("\0")
      .filter(Boolean);
  } catch {
    return null;
  }
}

function kindOf(path: string): "file" | "folder" | null {
  try {
    const found = statSync(path);
    return found.isDirectory() ? "folder" : "file";
  } catch {
    return null;
  }
}

/** Names that are files even when git's folder is not known. `config.d` and `my.app` can be folders. */
const FILE_NAME = /[^/.]\.(?:[cm]?[jt]sx?|json|md|mdx|txt|css|scss|html?|vue|svelte|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|sql|ya?ml|toml|xml|svg|png|jpe?g|gif|lock)$/i;

function isIgnored(path: string): boolean {
  try {
    execFileSync("git", ["-c", "core.fsmonitor=false", "check-ignore", "-q", "--", basename(path)], { cwd: dirname(path), stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** `src/{a,b}.ts` as the paths it stands for. A nested or very long list stays as it is and counts as unknown. */
function expandBraces(path: string): string[] {
  const list = /^([^{}]*)\{([^{}]*,[^{}]*)\}([^{}]*)$/.exec(path);
  const names = list?.[2].split(",") ?? [];
  return list && names.length <= 50 ? names.map((name) => list[1] + name + list[3]) : [path];
}

/** A path that can only mean the one file it names. The caller judges that name. */
function namesOneFile(path: string, directory: string | null): boolean {
  if (/[*?[$`{~]|^:/.test(path)) return false;
  const kind = directory === null ? null : kindOf(resolve(directory, path));
  return kind === "file" || (kind === null && FILE_NAME.test(path));
}

/**
 * Secret files a narrow add or commit would take without naming them: through a folder, a pattern or
 * `add -u`. A path that names one file is left to the caller, which judges the name itself.
 * `made` are the files the same command makes first: `cp local.env api/.env && git add api`.
 * `cwd` is null when the command changed folder in a way that could not be followed.
 */
export function secretsStagedBy(git: LocalGitCommand, cwd: string | null, isSecret: (path: string) => boolean, made: readonly string[] = []): StagedSecrets {
  const none: StagedSecrets = { files: [], unsure: false };
  const args = stageArgs(git);
  const { paths: given, short, long } = args;
  const paths = given.flatMap(expandBraces);
  const add = isAdd(git);
  if (add ? isDryRun(git, args) : git.subcommand !== "commit") return none;
  const update = add && (short.includes("u") || long.has("--update"));
  if (long.has("--pathspec-from-file")) return { files: [], unsure: true };
  if (paths.length === 0 && !update) return none;

  const directory = cwd === null ? null : gitDirectory(git, cwd);
  const open = paths.filter((path) => !namesOneFile(path, directory));
  if (open.length === 0 && !update) return none;
  if (directory === null || open.some((path) => /[$`{~]/.test(path))) return { files: [], unsure: true };

  const force = add && (short.includes("f") || long.has("--force"));
  const untracked = force ? ["-o"] : ["-o", "--exclude-standard"];
  const listed = listFiles(directory, add && !update ? ["-m", ...untracked] : ["-m"], !update ? open : paths.length > 0 ? paths : [":/"]);
  if (listed === null) return { files: [], unsure: true };
  const files = listed.filter(isSecret);
  if (add && !update) {
    const folders = open.map((path) => resolve(directory, path.replace(/^:\//, "").replace(/[^/]*[*?[].*$/, "")));
    for (const path of made) {
      if (isSecret(path) && folders.some((folder) => path.startsWith(folder + sep)) && (force || !isIgnored(path))) files.push(basename(path));
    }
  }
  if (files.length > 0) return { files, unsure: false };
  if (listed.length > 0 || !add || update) return { files, unsure: false };

  // Nothing matched. A folder made earlier in the same command is not there yet, so look at the whole tree.
  if (open.every((path) => kindOf(resolve(directory, path.replace(/[^/]*[*?[].*$/, ""))) === "folder")) return none;
  const nearby = (listFiles(directory, ["-m", ...untracked], []) ?? []).filter(isSecret);
  return { files: nearby, unsure: nearby.length > 0 };
}

/** Files that differ from the last commit, new ones included, as paths from the top of the repository.
 *  Undefined when git cannot say, for example outside a repository. */
export function changedFiles(cwd: string): string[] | undefined {
  try {
    const args = ["-c", "core.fsmonitor=false", "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"];
    const records = execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5000, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    // `XY path`; a rename is followed by its old path, without the letters.
    return records.split("\0").filter(Boolean).map((record) => (/^[ MADRCUT?!]{2} /.test(record) ? record.slice(3) : record));
  } catch {
    return undefined;
  }
}
