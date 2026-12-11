/**
 * A pull request named in chat: owner/repo and number. `onDelta` is set when it
 * was mentioned by a delta.shopify.io URL (or by shorthand after its repo moved
 * to Delta), which proves Delta hosts it. `onGitHub` is set when it was
 * mentioned by a github.com URL or a Graphite link to a GitHub PR.
 */
export type PrRef = { owner: string; repo: string; number: number; onDelta?: boolean; onGitHub?: boolean };

/** A chat message and, when known, when it was sent (epoch milliseconds). */
export type ConversationMessage = { text: string; createdAt?: number };

const SEGMENT = "[A-Za-z0-9_.-]+";
/** Indexes of the alternatives in PATTERN (each alternative has 3 groups). BYOR is 0 and proves no host. */
const GITHUB_ALTERNATIVE = 1;
const DELTA_ALTERNATIVE = 2;
const GRAPHITE_ALTERNATIVE = 3;
const BARE_ALTERNATIVE = 4;
// Each alternative captures owner, repo, number. Issues are deliberately not matched.
const PATTERN = new RegExp(
  [
    // https://byor.quick.shopify.io/repos/shop/world/pulls/123[/timeline]
    `https?://byor\\.quick\\.shopify\\.io/repos/(${SEGMENT})/(${SEGMENT})/pulls?/(\\d+)`,
    // https://github.com/shop/world/pull/123
    `https?://(?:www\\.)?github\\.com/(${SEGMENT})/(${SEGMENT})/pull/(\\d+)`,
    // https://delta.shopify.io/[repos/]shop/world/pull[s]/123
    `https?://delta\\.shopify\\.io/(?:repos/)?(${SEGMENT})/(${SEGMENT})/pulls?/(\\d+)`,
    // https://app.graphite.com/github/pr/shop/world/123[/title]: Graphite reviews GitHub PRs
    `https?://app\\.graphite\\.(?:dev|com)/github/pr/(${SEGMENT})/(${SEGMENT})/(\\d+)`,
    // shop/world#123 (not part of a path or URL). Markdown italics ("_shop/world#1_") may wrap it;
    // "docs/setup#2-install" and "foo/bar#123abc" are heading anchors, not PR numbers.
    `(?<![A-Za-z0-9/.:-])(?<![A-Za-z0-9]_)([A-Za-z0-9][A-Za-z0-9_.-]*)/(${SEGMENT})#(\\d+)(?![A-Za-z0-9-])(?!_[A-Za-z0-9])`,
  ].join("|"),
  "gi",
);

/** Repos that moved from GitHub to Delta: shorthand written from the cut-over on means the Delta PR. */
const DELTA_MIGRATED_REPOS: Readonly<Record<string, number>> = {
  "shopify-playground/bb-marketplace": Date.UTC(2026, 11, 7),
};
/** Organizations that moved to Delta as a whole. A repo listed above keeps its own, earlier date. */
const DELTA_MIGRATED_OWNERS: Readonly<Record<string, number>> = {
  "shopify-playground": Date.UTC(2026, 11, 9),
};
const deltaCutover = (owner: string, repo: string): number | undefined =>
  DELTA_MIGRATED_REPOS[`${owner}/${repo}`.toLowerCase()] ?? DELTA_MIGRATED_OWNERS[owner.toLowerCase()];

// "src/app.tsx#12" is a file link, not a PR. GitHub owners have no "_" or ".", and are not all digits.
const BARE_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
// ".js" (next/next.js#1) and ".io" (foo/bar.github.io#1) are real repo names, so they are not listed.
const FILE_EXTENSION = new RegExp(
  `\\.(?:${[
    "ts", "tsx", "jsx", "mjs", "cjs", "mts", "cts", "md", "markdown", "rb", "py", "go", "rs", "json", "css", "scss", "less",
    "html", "htm", "yml", "yaml", "txt", "sh", "zsh", "sql", "java", "kt", "swift", "c", "h", "cpp", "toml", "xml", "svg",
    "png", "jpg", "jpeg", "webp", "lock", "env", "erb", "haml", "graphql", "gql", "proto",
  ].join("|")})$`,
  "i",
);
const isFileLink = (owner: string, repo: string) => !BARE_OWNER.test(owner) || /^\d+$/.test(owner) || FILE_EXTENSION.test(repo);

// Example text in docs and chat ("owner/repo#123"), not a real PR.
const PLACEHOLDER_OWNERS = new Set(["owner", "org", "organization", "user", "username", "your-org", "your-name", "you", "example", "foo"]);
const PLACEHOLDER_REPOS = new Set(["repo", "repository", "your-repo", "example", "bar"]);
/**
 * Shorthand is example text when either half is a stand-in. A URL names a real
 * repo ("Shopify/example", "user/dotfiles"), so both halves must be stand-ins.
 */
function isPlaceholder(owner: string, repo: string, shorthand: boolean) {
  const placeholderOwner = PLACEHOLDER_OWNERS.has(owner.toLowerCase());
  const placeholderRepo = PLACEHOLDER_REPOS.has(repo.toLowerCase());
  // "x/y#1", "a/b#2": single-letter stand-ins
  const singleLetters = owner.length === 1 && repo.length === 1;
  return (shorthand ? placeholderOwner || placeholderRepo : placeholderOwner && placeholderRepo) || singleLetters;
}

// "shop/issues-lending#1012" is an issue: these repos hold issues only. A /pull/ URL still names a PR.
const isIssuesRepo = (repo: string) => /^issues(?:-|$)/i.test(repo);

const keyOf = (ref: PrRef) => `${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase();

/**
 * Every PR named in `text`, in order of appearance (duplicates kept). `createdAt`
 * is when the message was sent; it routes shorthand for repos that moved to Delta.
 */
export function findPrRefs(text: string, createdAt?: number): PrRef[] {
  const refs: PrRef[] = [];
  for (const match of text.matchAll(PATTERN)) {
    const groups = match.slice(1);
    const start = groups.findIndex((value) => value !== undefined);
    if (start < 0) continue;
    const [owner, rawRepo, digits] = groups.slice(start, start + 3) as [string, string, string];
    const repo = rawRepo.replace(/\.git$/i, "");
    const number = Number(digits);
    const alternative = start / 3;
    const shorthand = alternative === BARE_ALTERNATIVE;
    if (!repo || isPlaceholder(owner, repo, shorthand)) continue;
    if (owner.includes("..") || repo.includes("..") || !Number.isSafeInteger(number) || number <= 0) continue;
    if (shorthand && (isFileLink(owner, repo) || isIssuesRepo(repo))) continue;
    const ref: PrRef = { owner, repo, number };
    if (alternative === DELTA_ALTERNATIVE) ref.onDelta = true;
    else if (alternative === GITHUB_ALTERNATIVE || alternative === GRAPHITE_ALTERNATIVE) ref.onGitHub = true;
    else {
      // Shorthand and BYOR links prove no host: the repo and the date decide.
      const cutover = deltaCutover(owner, repo);
      if (cutover !== undefined && createdAt !== undefined && createdAt >= cutover) ref.onDelta = true;
    }
    refs.push(ref);
  }
  return refs;
}

/**
 * The host a mention proves: "d" Delta, "g" GitHub, "" for shorthand, which
 * proves none. A github.com link to a PR that Delta hosts counts as Delta.
 */
function evidence(ref: PrRef): "d" | "g" | "" {
  if (ref.onDelta) return "d";
  if (!ref.onGitHub) return "";
  return prHost(ref) === "delta" ? "d" : "g";
}
const withEvidence = (ref: PrRef, host: "d" | "g"): PrRef =>
  host === "d" ? { ...ref, onDelta: true } : { ...ref, onGitHub: true };

/**
 * Distinct PRs across `inputs` (oldest message first), most recently mentioned
 * first. A PR linked on both Delta and GitHub stays as two entries; shorthand
 * joins the entry that has host evidence (Delta first).
 */
export function latestPrs(inputs: readonly (string | ConversationMessage)[]): PrRef[] {
  // Keyed by PR, then by evidence.
  const byKey = new Map<string, PrRef>();
  const put = (key: string, ref: PrRef) => {
    byKey.delete(key);
    byKey.set(key, ref);
  };
  for (const input of inputs) {
    const message = typeof input === "string" ? { text: input } : input;
    for (const ref of findPrRefs(message.text, message.createdAt)) {
      const key = keyOf(ref);
      const host = evidence(ref);
      if (host) {
        byKey.delete(`${key}|`);
        put(`${key}|${host}`, ref);
      } else if (byKey.has(`${key}|d`)) put(`${key}|d`, withEvidence(ref, "d"));
      else if (byKey.has(`${key}|g`)) put(`${key}|g`, withEvidence(ref, "g"));
      else put(`${key}|`, ref);
    }
  }
  return [...byKey.values()].reverse();
}

/** Merge fresh results over earlier ones, retaining PRs and host evidence from prior windows. */
export function mergePrs(fresh: readonly PrRef[], earlier: readonly PrRef[]): PrRef[] {
  const earlierEvidence = new Set(earlier.map((ref) => `${keyOf(ref)}|${evidence(ref)}`));
  const seen = new Set<string>();
  const merged = fresh.map((ref) => {
    const key = keyOf(ref);
    let next = ref;
    if (!evidence(ref)) {
      if (earlierEvidence.has(`${key}|d`)) next = withEvidence(ref, "d");
      else if (earlierEvidence.has(`${key}|g`)) next = withEvidence(ref, "g");
    }
    seen.add(key);
    seen.add(`${key}|${evidence(next)}`);
    return next;
  });
  // Earlier shorthand is the same PR as any fresh entry; an earlier link stays unless the same host is fresh.
  return [...merged, ...earlier.filter((ref) => !seen.has(evidence(ref) ? `${keyOf(ref)}|${evidence(ref)}` : keyOf(ref)))];
}

/** Whether two PR lists are the same PRs, in the same order, with the same host evidence. */
export function prsEqual(a: readonly PrRef[], b: readonly PrRef[]): boolean {
  return a.length === b.length && a.every((ref, index) => {
    const other = b[index]!;
    return ref.owner === other.owner && ref.repo === other.repo && ref.number === other.number
      && Boolean(ref.onDelta) === Boolean(other.onDelta) && Boolean(ref.onGitHub) === Boolean(other.onGitHub);
  });
}

export const prLabel = (ref: PrRef) => `${ref.owner}/${ref.repo}#${ref.number}`;

export type PrHost = "delta" | "github";

/** shop/world PRs numbered from here up were created on Gitstream or Delta; Delta hosts them all. Below it, GitHub. */
const FIRST_SHOP_WORLD_DELTA_PR = 2_000_000;

/**
 * Where the PR lives. Delta hosts shop/world (from PR 2,000,000) and anything
 * mentioned by a Delta URL; every other repo is on GitHub.
 */
export function prHost(ref: PrRef): PrHost {
  if (ref.onDelta) return "delta";
  const isShopWorld = ref.owner.toLowerCase() === "shop" && ref.repo.toLowerCase() === "world";
  return isShopWorld && ref.number >= FIRST_SHOP_WORLD_DELTA_PR ? "delta" : "github";
}

export const hostName = (host: PrHost) => (host === "delta" ? "Delta" : "GitHub");

/**
 * The PR's canonical link on its host. Delta's link goes through its PR router,
 * which sends each person to the review site they prefer.
 */
export function prUrl(ref: PrRef): string {
  const path = `${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/pull/${ref.number}`;
  return prHost(ref) === "delta" ? `https://delta.shopify.io/${path}` : `https://github.com/${path}`;
}

/**
 * Every chat message in a timeline response, oldest first. Walks nested rows
 * (a turn's intermediate assistant messages live under `children`).
 */
export function conversationMessages(rows: unknown): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    if (row.kind === "conversation" && typeof row.text === "string") {
      messages.push({ text: row.text, createdAt: typeof row.createdAt === "number" ? row.createdAt : undefined });
    }
    if (Array.isArray(row.children)) walk(row.children);
  };
  walk(rows);
  return messages;
}

/** Text of every chat message in a timeline response, oldest first. */
export const conversationTexts = (rows: unknown): string[] => conversationMessages(rows).map((message) => message.text);
