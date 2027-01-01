import { writeFileSync } from "node:fs";
// Run at the Orca repo root with Node 24 and the repo's zod dependency.
// ORCA_BACKGROUND_LAUNCH=1 timeout 15 node --experimental-transform-types /path/to/host.mjs
// Fixtures replace glab, project discovery, translation and the RPC transport. No shell or network.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const file = (path) => pathToFileURL(resolve(path)).href;
const require = createRequire(file("package.json"));
const zod = file(require.resolve("zod").replace(/index\.cjs$/, "index.js"));
const project = { host: "gitlab.example.org", path: "org/a" };
const stubs = {
  "mobile-i18n": "export const translate = (key, message) => message",
  "glab-exec-file": "export const glabExecFileAsync = args => globalThis.fixtureGlab(args)",
  "gitlab-known-host-probe": 'export const getGlabKnownHosts = async () => ["gitlab.example.org"]',
  "gitlab-issue-source-resolution":
    "export const resolveIssueSource = async () => ({source:" + JSON.stringify(project) + "})",
  "gitlab-project-ref-resolution": `
    export const glabHostnameArgs = project => ['--hostname', project.host]
    export const glabProjectExecOptions = () => ({})
    export const glabRepoExecOptions = null, getProjectRef = null`,
  "glab-host-trust": "export const resolveAuthorizedGlabProjectRef = null",
  "glab-remote-web-origin": "export const resolveGitLabRemoteProjectPath = null",
  "gitlab-auth-and-rate-limit": "export const readGlabViewer = null",
  "task-repository-eligibility": "export const isTaskRepositoryIneligible = null",
};
registerHooks({
  resolve(id, context, next) {
    if (id === "zod") return { url: zod, shortCircuit: true };
    const stub = stubs[id.split("/").at(-1)];
    if (stub)
      return { url: "data:text/javascript," + encodeURIComponent(stub), shortCircuit: true };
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

const { listWorkItems } = await import(file("src/main/gitlab/work-items/work-item-queries.ts"));
const { fanOutSmartSearch } = await import(
  file("mobile/src/new-workspace/source-selection/smart-source-fan-out.ts")
);
const { buildSmartWorkspaceSourceRows } = await import(
  file("src/shared/new-workspace/smart-workspace-source-results.ts")
);
const issue = {
  iid: 7,
  title: "Investigate build failures",
  state: "opened",
  updated_at: "2026-12-30T11:00:00Z",
  web_url: "https://gitlab.example.org/org/a/-/issues/7",
};
const mr = {
  iid: 8,
  title: "Fix the Linux build",
  state: "opened",
  updated_at: "2026-12-30T12:00:00Z",
  web_url: "https://gitlab.example.org/org/a/-/merge_requests/8",
  source_branch: "linux",
  target_branch: "main",
};
const cases = [
  ["healthy", null, [8, 7]],
  ["issue timeout", "issues", [8]],
  ["MR timeout", "merge_requests", [7]],
  ["issues disabled", "disabled", [8]],
  ["both timed out", "both", []],
];
let failures = 0;
for (const [name, fail, expected] of cases) {
  for (const mode of ["gitlab", "smart"]) {
    const requests = [];
    globalThis.fixtureGlab = async (args) => {
      const path = args.at(-1);
      const target = path.split("?")[0].split("/").pop();
      requests.push(target);
      assert.match(path, /^projects\/org%2Fa\/(issues|merge_requests)\?/);
      assert.match(path, /&search=build$/);
      if (target === fail || fail === "both") throw new Error("network timeout");
      if (fail === "disabled" && target === "issues") throw new Error("HTTP 404");
      return {
        stdout:
          target === "issues"
            ? JSON.stringify([issue])
            : "HTTP/1.1 200 OK\r\nX-Total: 1\r\nX-Total-Pages: 1\r\n\r\n" + JSON.stringify([mr]),
      };
    };
    let host;
    const client = {
      async sendRequest(method, params) {
        if (method === "repo.searchRefs") return { ok: true, result: { refs: [] } };
        assert.equal(method, "gitlab.listWorkItems");
        assert.equal(params.repo, "id:alpha");
        const { state, page, perPage, query } = params;
        host = await listWorkItems("/fixture", state, page, perPage, undefined, query);
        return { ok: true, result: JSON.parse(JSON.stringify(host)) };
      },
    };
    const args = {
      mode,
      repoId: "alpha",
      query: "build",
      gitlabAvailable: true,
      githubAvailable: false,
      linearAvailable: false,
      jiraAvailable: false,
      mrStateFilter: "opened",
    };
    const fan = await fanOutSmartSearch({ ...args, client });
    const rows = buildSmartWorkspaceSourceRows({
      ...args,
      ...fan,
      value: "build",
      resultLimit: 20,
    }).filter((row) => row.kind === "gitlab");
    if (name === "issue timeout" && mode === "gitlab" && process.argv[2]) {
      writeFileSync(process.argv[2], JSON.stringify(host, null, 2) + "\n");
    }
    const listed = host.items.map((item) => item.number);
    const selected = rows.map((row) => row.item.number);
    const timeout = fail !== null && fail !== "disabled";
    assert.deepEqual(requests.sort(), ["issues", "merge_requests"]);
    assert.deepEqual(listed, expected);
    assert.equal(host.error?.type, timeout ? "network_error" : undefined);
    assert.equal(fan.error, timeout && mode === "gitlab" ? host.error.message : "");
    for (const { item } of rows) {
      assert.equal(item.repoId, "alpha");
      assert.deepEqual(item.projectRef, project);
    }
    const ok = selected.join() === expected.join();
    if (!ok) failures++;
    console.log(
      ok ? "PASS" : "FAIL",
      name,
      mode,
      JSON.stringify({
        host: listed,
        picker: selected,
        error: host.error?.type ?? null,
        notice: fan.error,
      }),
    );
  }
}
delete globalThis.fixtureGlab;
console.log(cases.length * 2 - failures, "passed,", failures, "failed");
if (failures) process.exitCode = 1;
