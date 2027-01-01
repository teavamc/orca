// Run from the Orca repository root with Node 24 and its locked zod dependency.
// ORCA_BACKGROUND_LAUNCH=1 timeout 15 node --experimental-transform-types /path/to/replay.mjs
// Only transport responses and translation are fixtures. No network, UI, or workspace writes.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const file = (path) => pathToFileURL(resolve(path)).href;
const require = createRequire(file("package.json"));
const zod = file(require.resolve("zod").replace(/index\.cjs$/, "index.js"));
registerHooks({
  resolve(id, context, next) {
    if (id === "zod") return { url: zod, shortCircuit: true };
    if (id.endsWith("/i18n/mobile-i18n")) {
      return {
        url: "data:text/javascript,export const translate=(key,message)=>message",
        shortCircuit: true,
      };
    }
    if (id.startsWith("#shared/")) id = file("src/shared/" + id.slice(8));
    if (id.startsWith(".") || id.startsWith("file:")) {
      for (const suffix of [".ts", "/index.ts"]) {
        const url = new URL(id + suffix, context.parentURL);
        if (existsSync(url)) return { url: url.href, shortCircuit: true };
      }
    }
    return next(id, context);
  },
});

const base = "mobile/src/new-workspace/source-selection/";
const { fanOutSmartSearch } = await import(file(base + "smart-source-fan-out.ts"));
const { buildSmartWorkspaceSourceRows } = await import(
  file("src/shared/new-workspace/smart-workspace-source-results.ts")
);
const { buildGitLabLinkedWorkItem } = await import(file(base + "composer-linked-work-item.ts"));
const { toTaskItem } = await import(file(base + "composer-work-item-task.ts"));

const projectRef = { host: "gitlab.example.org", path: "org/a" };
const shared = { labels: [], state: "opened", updatedAt: "2026-12-30T12:00:00Z", projectRef };
const mr = {
  ...shared,
  type: "mr",
  number: 8,
  title: "Fix the Linux build",
  url: "https://gitlab.example.org/org/a/-/merge_requests/8",
};
const issue = {
  ...shared,
  type: "issue",
  number: 7,
  title: "Investigate build failures",
  url: "https://gitlab.example.org/org/a/-/issues/7",
};
const timeout = { type: "network_error", message: "The request timed out." };
const stopped = "WSL distro 'Test' is not running. Retry, or open a terminal in it, to start it.";
const cases = [
  ["both listed", { items: [issue, mr] }, [7, 8], ""],
  ["MR alone", { items: [mr] }, [8], ""],
  ["issue alone", { items: [issue] }, [7], ""],
  ["issues failed", { items: [mr], error: timeout }, [8], timeout.message],
  ["MRs failed", { items: [issue], error: timeout }, [7], timeout.message],
  ["no usable rows", { items: [], error: timeout }, [], timeout.message],
  ["no project", { items: [], error: { type: "not_found", message: "No project." } }, [], ""],
  ["transport refusal", null, [], "Host unavailable."],
  [
    "stopped WSL",
    { items: [], error: { type: "unknown", message: stopped } },
    [],
    "WSL distro 'Test' is not running. Open a terminal in it to start it.",
  ],
];

let passed = 0;
let failed = 0;
async function run(name, mode, result, expectedNumbers, expectedMessage) {
  const query = "build";
  const calls = [];
  const client = {
    async sendRequest(method, params) {
      calls.push({ method, params });
      if (method === "repo.searchRefs") return { ok: true, result: { refs: ["refs/heads/build"] } };
      if (method === "github.listWorkItems")
        return {
          ok: true,
          result: { items: [{ ...issue, number: 42, url: "https://github.com/org/a/issues/42" }] },
        };
      if (method !== "gitlab.listWorkItems") throw new Error("Unexpected method " + method);
      if (!result)
        return { ok: false, error: { code: "runtime_error", message: "Host unavailable." } };
      return { ok: true, result };
    },
  };
  const args = {
    client,
    mode,
    query,
    repoId: "alpha",
    mrStateFilter: "opened",
    gitlabAvailable: true,
    githubAvailable: true,
    linearAvailable: false,
    jiraAvailable: false,
  };
  const fan = await fanOutSmartSearch(args);
  const rows = buildSmartWorkspaceSourceRows({ ...args, ...fan, value: query, resultLimit: 20 });
  const gitlab = rows.filter((row) => row.kind === "gitlab");
  const numbers = gitlab.map((row) => row.item.number);
  const error = mode === "gitlab" ? expectedMessage : "";
  try {
    assert.deepEqual(numbers, expectedNumbers);
    assert.equal(fan.error, error);
    const github = rows.filter((row) => row.kind === "github").map((row) => row.item.number);
    assert.deepEqual(github, mode === "gitlab" ? [] : [42]);
    assert.deepEqual(
      rows.filter((row) => row.kind === "branch").map((row) => row.refName),
      mode === "smart" ? ["refs/heads/build"] : [],
    );
    const requests = calls.filter((call) => call.method === "gitlab.listWorkItems");
    assert.equal(requests.length, mode === "github" ? 0 : 1);
    if (requests.length)
      assert.deepEqual(requests[0].params, {
        repo: "id:alpha",
        state: "opened",
        page: 1,
        perPage: 50,
        query,
      });
    for (const row of gitlab) {
      const payload = toTaskItem(buildGitLabLinkedWorkItem(row.item), "different-repo");
      assert.equal(payload.provider, "gitlab");
      assert.equal(payload.source.repoId, "alpha");
      assert.deepEqual(payload.source.projectRef, projectRef);
      assert.equal(payload.source.type, row.item.number === 7 ? "issue" : "mr");
      assert.equal(payload.source.number, row.item.number);
      assert.equal(payload.source.url, row.item.number === 7 ? issue.url : mr.url);
    }
    passed++;
    console.log("PASS", mode, name, JSON.stringify({ numbers, message: fan.error }));
  } catch (e) {
    failed++;
    console.log(
      "FAIL",
      mode,
      name,
      JSON.stringify({ numbers, expectedNumbers, message: fan.error, assertion: e.message }),
    );
  }
}
for (const [name, result, expected, message] of cases) {
  for (const mode of ["gitlab", "smart"]) await run(name, mode, result, expected, message);
}
await run("GitHub only", "github", null, [], "");
console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
