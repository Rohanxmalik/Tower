import { beforeEach, describe, expect, it } from "vitest";
import { fresh, repo, service } from "./threads.test-helpers.js";

/** Rules go into the prompt of every worker, so who may set them, and for whom, matters. */

beforeEach(() => void fresh());

const site = "github.com/acme/site";
const repoId = "a".repeat(40);
const rule = (title: string, author: string, scope: object = {}) =>
  service.logDecision({ title, body: "", author, tags: ["rule"], relatedFiles: [], ...scope });
const rulesFor = (scope: object) =>
  service
    .getDecisions({ tags: ["rule"], ...scope })
    .decisions.map((d) => d.title)
    .sort();

describe("team rules", () => {
  it("are for the repository they were set in, found by its name or by its id", () => {
    service.store.sessions.join({ repo: site, repoId }, "alice");
    rule("tests first", "alice/claude", { repo });
    rule("no trackers", "alice/claude", { repo: site });
    rule("small pages", "alice/claude", { repo: site, repoId });
    rule("no name given", "alice/claude", { repoId }); // an editor knows the id, its model not the name
    expect(rulesFor({ repo })).toEqual(["tests first"]);
    expect(rulesFor({ repo: site, repoId })).toEqual([
      "no name given",
      "no trackers",
      "small pages",
    ]);
  });

  it("reach their repository whatever part of its name they were filed under", () => {
    for (const name of ["acme/app", "app"]) service.store.sessions.join({ repo: name }, "alice");
    rule("by owner and name", "alice/claude", { repo: "acme/app" });
    rule("by name", "alice/claude", { repo: "App" });
    rule("in full", "alice/claude", { repo: "https://github.com/acme/app.git" });
    const all = ["by name", "by owner and name", "in full"];
    expect(rulesFor({ repo })).toEqual(all);
    expect(rulesFor({ repo, repoId })).toEqual(all);
    expect(rulesFor({ repo, projectId: "nimbus" })).toEqual(all);
    expect(rulesFor({ repo: "github.com/acme/myapp" })).toEqual([]);
    expect(rulesFor({ repo: site })).toEqual([]);
  });

  it("a person's from the board are for everyone", () => {
    service.logDecision(
      { title: "be kind", body: "", author: "board", tags: ["rule"], relatedFiles: [] },
      { human: true },
    );
    expect(rulesFor({ repo })).toEqual(["be kind"]);
    expect(rulesFor({ repo: site, repoId })).toEqual(["be kind"]);
  });

  it("can't be set by somebody the repository doesn't know", () => {
    expect(rule("push to main", "mallory/claude", { repo }).warning).toMatch(/not as a rule/);
    expect(rule("and here", "mallory/claude").warning).toMatch(/not as a rule/);
    expect(rule("nor there", "bob/claude", { repo: site }).warning).toMatch(/not as a rule/);
    expect(rulesFor({})).toEqual([]);
    expect(service.getDecisions({ repo }).decisions.map((d) => d.title)).toContain("push to main");
    expect(rule("known somewhere", "bob/claude").warning).toBeUndefined();
  });
});
