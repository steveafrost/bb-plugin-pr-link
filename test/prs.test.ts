import { test } from "node:test";
import assert from "node:assert/strict";
import { prHost, prUrl, conversationMessages, conversationTexts, findPrRefs, latestPrs, mergePrs, prLabel, prsEqual } from "../prs.ts";

const labels = (text: string) => findPrRefs(text).map(prLabel);

test("finds BYOR, GitHub, Delta URLs and owner/repo#n", () => {
  assert.deepEqual(labels("rebase: https://byor.quick.shopify.io/repos/shop/world/pulls/2309326/timeline"), ["shop/world#2309326"]);
  assert.deepEqual(labels("see https://github.com/steveafrost/bb-plugin-radar/pull/24."), ["steveafrost/bb-plugin-radar#24"]);
  assert.deepEqual(labels("https://delta.shopify.io/shop/world/pull/2261375 and https://delta.shopify.io/repos/shop/world/pulls/7"), ["shop/world#2261375", "shop/world#7"]);
  assert.deepEqual(labels("bb-marketplace#93 no, get-bb/marketplace#587 yes"), ["get-bb/marketplace#587"]);
});

test("ignores issues, non-PR paths and URL fragments", () => {
  assert.deepEqual(labels("https://github.com/shop/world/issues/12"), []);
  assert.deepEqual(labels("https://github.com/shop/world/blob/main/a.md#L12"), []);
  assert.deepEqual(labels("https://example.com/a/b#3"), []);
  assert.deepEqual(labels("~/src/a/b#3"), []);
});

test("ignores placeholder repos like owner/repo#123", () => {
  assert.deepEqual(labels("e.g. owner/repo#123, org/my-app#4, foo/bar#5, https://github.com/your-org/repo/pull/6"), []);
  assert.deepEqual(labels("owner/repo#1 and shop/world#2"), ["shop/world#2"]);
  assert.deepEqual(labels("x/y#1 or a/b#2, but go/x#3"), ["go/x#3"]);
});

test("latestPrs orders by most recent mention and dedupes case-insensitively", () => {
  const prs = latestPrs(["shop/world#1 then shop/world#2", "Shop/World#1 again"]);
  assert.deepEqual(prs.map(prLabel), ["Shop/World#1", "shop/world#2"]);
});

test("mergePrs keeps earlier PRs after fresh ones", () => {
  const merged = mergePrs(findPrRefs("acme/app#2"), findPrRefs("acme/app#1 acme/app#2"));
  assert.deepEqual(merged.map(prLabel), ["acme/app#2", "acme/app#1"]);
});

test("mergePrs keeps Delta routing across windows without changing fresh order or casing", () => {
  const earlier = latestPrs(["acme/app#1", "https://delta.shopify.io/acme/app/pull/3"]);
  const fresh = latestPrs(["acme/app#3", "acme/app#4 and acme/other#3", "Acme/App#3 again"]);

  assert.deepEqual(mergePrs(fresh, earlier).map(prUrl), [
    "https://delta.shopify.io/Acme/App/pull/3",
    "https://github.com/acme/other/pull/3",
    "https://github.com/acme/app/pull/4",
    "https://github.com/acme/app/pull/1",
  ]);
});

test("mergePrs retains Delta routing through repeated refreshes", () => {
  const earlier = latestPrs(["https://delta.shopify.io/acme/app/pull/3"]);
  const first = mergePrs(latestPrs(["acme/app#3"]), earlier);
  const second = mergePrs(latestPrs(["acme/app#4"]), first);
  const third = mergePrs(latestPrs(["acme/app#3"]), second);

  assert.deepEqual(third.map(prUrl), [
    "https://delta.shopify.io/acme/app/pull/3",
    "https://github.com/acme/app/pull/4",
  ]);
});

test("prUrl links each PR to its host", () => {
  assert.equal(prUrl({ owner: "shop", repo: "world", number: 2309326 }), "https://delta.shopify.io/shop/world/pull/2309326");
  assert.equal(prUrl({ owner: "Shop", repo: "World", number: 2151771 }), "https://delta.shopify.io/Shop/World/pull/2151771");
  assert.equal(prUrl({ owner: "shop", repo: "world", number: 512 }), "https://github.com/shop/world/pull/512");
  assert.equal(prUrl({ owner: "steveafrost", repo: "bb-plugin-radar", number: 24 }), "https://github.com/steveafrost/bb-plugin-radar/pull/24");
});

test("prHost: mention source vs repo", () => {
  const [github, byor, delta] = findPrRefs(
    "https://github.com/shop/world/pull/2261375 https://byor.quick.shopify.io/repos/shopify-playground/tributary/pulls/22 https://delta.shopify.io/acme/app/pull/3",
  );
  assert.equal(prHost(github!), "delta", "shop/world >= 2,000,000 is on Delta even when linked via GitHub");
  assert.equal(prHost(byor!), "github");
  assert.equal(prHost(delta!), "delta", "a Delta URL proves the repo is on Delta");
  const [later] = latestPrs(["https://delta.shopify.io/acme/app/pull/3", "then acme/app#3"]);
  assert.equal(prHost(later!), "delta", "a later bare mention keeps the Delta host");
});

test("GitHub-only repos open on GitHub however they're mentioned", () => {
  // Mentions from thr_bje2c6f69y, which used to link to BYOR/Delta and fail to load.
  const prs = latestPrs([
    "opened [bb-marketplace#132](https://github.com/shopify-playground/bb-marketplace/pull/132)",
    "BYOR: `https://byor.quick.shopify.io/repos/shopify-playground/bb-marketplace/pulls/132`",
    "shopify-playground/bb-marketplace#209 is open",
  ]);
  assert.deepEqual(prs.map(prUrl), [
    "https://github.com/shopify-playground/bb-marketplace/pull/209",
    "https://github.com/shopify-playground/bb-marketplace/pull/132",
  ]);
});

test("conversationTexts walks nested rows and skips work rows", () => {
  const rows = [
    { kind: "conversation", role: "user", text: "one" },
    { kind: "turn", children: [{ kind: "work", text: "shop/world#9" }, { kind: "conversation", role: "assistant", text: "two" }] },
  ];
  assert.deepEqual(conversationTexts(rows), ["one", "two"]);
});

test("matches URL hosts in any case", () => {
  const [github, delta, byor] = findPrRefs(
    "https://GitHub.com/acme/app/pull/1 HTTPS://DELTA.SHOPIFY.IO/acme/app/pull/2 https://BYOR.quick.Shopify.io/repos/acme/app/pulls/3",
  );
  assert.deepEqual([github, delta, byor].map((ref) => prLabel(ref!)), ["acme/app#1", "acme/app#2", "acme/app#3"]);
  assert.equal(github!.onGitHub, true);
  assert.equal(delta!.onDelta, true);
  assert.equal(prHost(byor!), "github");
});

test("a .git suffix does not get a placeholder past the filter", () => {
  assert.deepEqual(labels("https://github.com/owner/repo.git/pull/6 owner/repo.git#1 acme/Repository.GIT#2"), []);
  assert.deepEqual(labels("https://github.com/acme/widgets.git/pull/6"), ["acme/widgets#6"]);
});

test("ignores two-segment relative file links in shorthand", () => {
  assert.deepEqual(labels("see src/app.tsx#12, test/prs.test.ts#3, docs/README.md#4 and config/deploy.YML#5"), []);
  assert.deepEqual(labels("lib/styles.css#1 db/schema.sql#2 assets/logo.svg#3 app/Gemfile.lock#4 proto/api.proto#5"), []);
  // Not GitHub owner names: a leading or trailing hyphen, "_" or ".", or digits only.
  assert.deepEqual(labels("-acme/app#1 acme-/app#2 my_org/app#3 v1.2/app#4 2026/notes#5"), []);
  assert.deepEqual(
    labels("next/next.js#1234 foo-org/bar.github.io#1 get-bb/marketplace#587 a1/b#2 7up/app#3"),
    ["next/next.js#1234", "foo-org/bar.github.io#1", "get-bb/marketplace#587", "a1/b#2", "7up/app#3"],
  );
  // A URL names its repo outright, so the file filter does not apply to it.
  assert.deepEqual(labels("https://github.com/my_org/notes.md/pull/9"), ["my_org/notes.md#9"]);
});

const CUTOVER = Date.UTC(2026, 11, 7);
const marketplace = "shopify-playground/bb-marketplace";

test("bb-marketplace shorthand routes to Delta from its cut-over", () => {
  const url = (text: string, createdAt?: number) => findPrRefs(text, createdAt).map(prUrl);
  assert.deepEqual(url(`${marketplace}#139`, CUTOVER), [`https://delta.shopify.io/${marketplace}/pull/139`]);
  assert.deepEqual(url(`Shopify-Playground/BB-Marketplace#139`, CUTOVER + 1), ["https://delta.shopify.io/Shopify-Playground/BB-Marketplace/pull/139"]);
  assert.deepEqual(url(`https://byor.quick.shopify.io/repos/${marketplace}/pulls/139`, CUTOVER), [`https://delta.shopify.io/${marketplace}/pull/139`]);
  assert.deepEqual(url(`${marketplace}#139`, CUTOVER - 1), [`https://github.com/${marketplace}/pull/139`]);
  assert.deepEqual(url(`${marketplace}#139`), [`https://github.com/${marketplace}/pull/139`]);
  assert.deepEqual(url(`https://github.com/${marketplace}/pull/139`, CUTOVER), [`https://github.com/${marketplace}/pull/139`]);
  assert.deepEqual(url("shopify-playground/tributary#22", CUTOVER), ["https://github.com/shopify-playground/tributary/pull/22"]);
});

const ORG_CUTOVER = Date.UTC(2026, 11, 9);

test("every shopify-playground repo routes to Delta from the day the org left GitHub", () => {
  const url = (text: string, createdAt?: number) => findPrRefs(text, createdAt).map(prUrl);
  assert.deepEqual(url("shopify-playground/tributary#22", ORG_CUTOVER - 1), ["https://github.com/shopify-playground/tributary/pull/22"]);
  assert.deepEqual(url("shopify-playground/tributary#22", ORG_CUTOVER), ["https://delta.shopify.io/shopify-playground/tributary/pull/22"]);
  assert.deepEqual(url("Shopify-Playground/Tributary#22", ORG_CUTOVER + 1), ["https://delta.shopify.io/Shopify-Playground/Tributary/pull/22"]);
  assert.deepEqual(
    url("https://byor.quick.shopify.io/repos/shopify-playground/scribe/pulls/3", ORG_CUTOVER),
    ["https://delta.shopify.io/shopify-playground/scribe/pull/3"],
  );
  assert.deepEqual(
    url("https://byor.quick.shopify.io/repos/shopify-playground/scribe/pulls/3", ORG_CUTOVER - 1),
    ["https://github.com/shopify-playground/scribe/pull/3"],
  );
  // No timestamp, another org, or an explicit github.com link: nothing proves Delta.
  assert.deepEqual(url("shopify-playground/tributary#22"), ["https://github.com/shopify-playground/tributary/pull/22"]);
  assert.deepEqual(url("shopify-playgrounds/tributary#22", ORG_CUTOVER), ["https://github.com/shopify-playgrounds/tributary/pull/22"]);
  assert.deepEqual(url("https://github.com/shopify-playground/tributary/pull/22", ORG_CUTOVER), ["https://github.com/shopify-playground/tributary/pull/22"]);
  // bb-marketplace keeps its own, earlier date.
  assert.deepEqual(url(`${marketplace}#139`, CUTOVER), [`https://delta.shopify.io/${marketplace}/pull/139`]);
  assert.deepEqual(url(`${marketplace}#139`, CUTOVER - 1), [`https://github.com/${marketplace}/pull/139`]);
});

test("shorthand in an issues-only repo is an issue, not a PR", () => {
  assert.deepEqual(labels("tracked in shop/issues-lending#1012, acme/issues#42 and Shop/Issues-Capital#7"), []);
  assert.deepEqual(labels("acme/issuestracker#3 acme/known-issues#4"), ["acme/issuestracker#3", "acme/known-issues#4"]);
  assert.deepEqual(labels("https://github.com/shop/issues-lending/pull/12"), ["shop/issues-lending#12"]);
  assert.deepEqual(labels("https://delta.shopify.io/shop/issues/pull/13"), ["shop/issues#13"]);
});

test("a number that runs into more text is a heading anchor, not a PR", () => {
  assert.deepEqual(labels("see docs/setup#2-install, acme/app#123abc, acme/app#123_abc and acme/app#12-3"), []);
  assert.deepEqual(labels("acme/app#123. acme/app#124, (acme/app#125) acme/app#126_ acme/app#127"), [
    "acme/app#123", "acme/app#124", "acme/app#125", "acme/app#126", "acme/app#127",
  ]);
});

test("finds Graphite links to GitHub PRs", () => {
  const [com, dev] = findPrRefs(
    "https://app.graphite.com/github/pr/ShopifyFRS/bourgeois/47578 and https://app.graphite.dev/github/pr/acme/app/12/fix-the-thing",
  );
  assert.deepEqual([com, dev].map((ref) => prUrl(ref!)), [
    "https://github.com/ShopifyFRS/bourgeois/pull/47578",
    "https://github.com/acme/app/pull/12",
  ]);
  assert.deepEqual([com!.onGitHub, com!.onDelta, dev!.onGitHub, dev!.onDelta], [true, undefined, true, undefined]);
  assert.deepEqual(labels("https://app.graphite.com/github/ShopifyFRS/bourgeois/47578 https://graphite.com/github/pr/acme/app/1"), []);
  // GitHub evidence: the Graphite link and a later Delta link are two entries, and shorthand joins the link.
  const delta = "https://delta.shopify.io/acme/app/pull/12";
  assert.deepEqual(latestPrs(["https://app.graphite.com/github/pr/acme/app/12", delta]).map(prUrl), [delta, "https://github.com/acme/app/pull/12"]);
  assert.equal(latestPrs(["https://app.graphite.com/github/pr/acme/app/12", "acme/app#12"])[0]!.onGitHub, true);
});

test("each kind of link carries exactly its own host evidence", () => {
  const evidence = (text: string) => findPrRefs(text).map((ref) => [ref.onGitHub ?? false, ref.onDelta ?? false]);
  assert.deepEqual(evidence("https://byor.quick.shopify.io/repos/acme/app/pulls/1"), [[false, false]]);
  assert.deepEqual(evidence("https://github.com/acme/app/pull/1"), [[true, false]]);
  assert.deepEqual(evidence("https://delta.shopify.io/acme/app/pull/1"), [[false, true]]);
  assert.deepEqual(evidence("https://app.graphite.com/github/pr/acme/app/1"), [[true, false]]);
  assert.deepEqual(evidence("acme/app#1"), [[false, false]]);
  // The file-link filter is for shorthand only, whichever alternative comes before it.
  assert.deepEqual(labels("https://app.graphite.com/github/pr/my_org/notes.md/9 my_org/notes.md#9"), ["my_org/notes.md#9"]);
});

test("a URL is a placeholder only when both halves are stand-ins", () => {
  assert.deepEqual(labels("https://github.com/Shopify/example/pull/5 https://github.com/user/dotfiles/pull/9"), ["Shopify/example#5", "user/dotfiles#9"]);
  assert.deepEqual(labels("https://delta.shopify.io/acme/repo/pull/3 https://byor.quick.shopify.io/repos/org/tools/pulls/4"), ["acme/repo#3", "org/tools#4"]);
  assert.deepEqual(labels("https://app.graphite.com/github/pr/acme/example/8"), ["acme/example#8"]);
  assert.deepEqual(labels("https://github.com/your-org/repo/pull/6 https://delta.shopify.io/owner/repo/pull/1 https://github.com/x/y/pull/2"), []);
  assert.deepEqual(labels("https://app.graphite.com/github/pr/owner/repo/1 https://byor.quick.shopify.io/repos/org/repository/pulls/1"), []);
  // Shorthand stays strict: one stand-in half is enough.
  assert.deepEqual(labels("Shopify/example#5 user/dotfiles#9 acme/repo#3"), []);
});

test("matches shorthand inside Markdown underscore italics and bold", () => {
  const url = (text: string) => findPrRefs(text).map(prUrl);
  assert.deepEqual(url("_shop/world#2700000_"), ["https://delta.shopify.io/shop/world/pull/2700000"]);
  assert.deepEqual(url("__shop/world#2700000__ and *shop/world#2700001*"), [
    "https://delta.shopify.io/shop/world/pull/2700000", "https://delta.shopify.io/shop/world/pull/2700001",
  ]);
  // An underscore inside a word is part of the name, which is not a GitHub owner.
  assert.deepEqual(labels("foo_shop/world#1 a_shop/world#2 my_org/app#3"), []);
});

test("latestPrs takes messages with timestamps", () => {
  const prs = latestPrs([
    { text: `${marketplace}#132`, createdAt: CUTOVER - 1 },
    `${marketplace}#133`,
    { text: `${marketplace}#139`, createdAt: CUTOVER },
  ]);
  assert.deepEqual(prs.map(prUrl), [
    `https://delta.shopify.io/${marketplace}/pull/139`,
    `https://github.com/${marketplace}/pull/133`,
    `https://github.com/${marketplace}/pull/132`,
  ]);
});

test("a PR linked on both GitHub and Delta keeps both links", () => {
  const github = `https://github.com/${marketplace}/pull/139`;
  const delta = `https://delta.shopify.io/${marketplace}/pull/139`;
  assert.deepEqual(latestPrs([github, delta]).map(prUrl), [delta, github]);
  assert.deepEqual(latestPrs([delta, github]).map(prUrl), [github, delta]);
  assert.deepEqual(latestPrs([delta, github, delta]).map(prUrl), [delta, github]);
  // Shorthand is one of them, not a third entry. It joins the Delta link.
  assert.deepEqual(latestPrs([github, delta, github, `${marketplace}#139`]).map(prUrl), [delta, github]);
  assert.deepEqual(latestPrs([`${marketplace}#139`, github]).map(prUrl), [github]);
  assert.deepEqual(latestPrs([github, `${marketplace}#139`]).map(prUrl), [github]);

  assert.deepEqual(mergePrs(latestPrs([delta]), latestPrs([github])).map(prUrl), [delta, github]);
  assert.deepEqual(mergePrs(latestPrs([github]), latestPrs([delta])).map(prUrl), [github, delta]);
  assert.deepEqual(mergePrs(latestPrs([github]), latestPrs([github, delta])).map(prUrl), [github, delta]);
  assert.deepEqual(mergePrs(latestPrs([`${marketplace}#139`]), latestPrs([github, delta])).map(prUrl), [delta, github]);
  assert.deepEqual(mergePrs(latestPrs([delta]), latestPrs([`${marketplace}#139`])).map(prUrl), [delta]);
  assert.deepEqual(mergePrs(latestPrs([github]), latestPrs([`${marketplace}#139`])).map(prUrl), [github]);
});

test("a github.com link to a shop/world PR on Delta is the same entry as its Delta link", () => {
  const prs = latestPrs(["https://github.com/shop/world/pull/2261375", "https://delta.shopify.io/shop/world/pull/2261375", "shop/world#2261375"]);
  assert.deepEqual(prs.map(prUrl), ["https://delta.shopify.io/shop/world/pull/2261375"]);
});

test("prsEqual compares PRs, order and host evidence", () => {
  const list = latestPrs(["acme/app#1", "https://delta.shopify.io/acme/app/pull/2"]);
  assert.equal(prsEqual(list, latestPrs(["acme/app#1", "https://delta.shopify.io/acme/app/pull/2"])), true);
  assert.equal(prsEqual(list, [...list].reverse()), false);
  assert.equal(prsEqual(list, list.slice(1)), false);
  assert.equal(prsEqual(latestPrs(["acme/app#2"]), latestPrs(["Acme/app#2"])), false);
  assert.equal(prsEqual(latestPrs(["acme/app#2"]), latestPrs(["acme/app#3"])), false);
  assert.equal(prsEqual(latestPrs(["acme/app#2"]), latestPrs(["https://delta.shopify.io/acme/app/pull/2"])), false);
  assert.equal(prsEqual(latestPrs(["acme/app#2"]), latestPrs(["https://github.com/acme/app/pull/2"])), false);
  assert.equal(prsEqual([], []), true);
});

test("conversationMessages keeps each message's timestamp", () => {
  const rows = [
    { kind: "conversation", text: "one", createdAt: 5 },
    { kind: "turn", createdAt: 6, children: [{ kind: "work", text: "skip", createdAt: 7 }, { kind: "conversation", text: "two", createdAt: "8" }] },
  ];
  assert.deepEqual(conversationMessages(rows), [{ text: "one", createdAt: 5 }, { text: "two", createdAt: undefined }]);
  assert.deepEqual(conversationTexts(rows), ["one", "two"]);
});
