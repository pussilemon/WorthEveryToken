import { describe, expect, it } from "vitest";
import { describeProtectedPaths, touchedProtectedPaths } from "../src/core/protected-paths.js";
import { ProjectConfigSchema } from "../src/config/schema.js";

describe("protected paths", () => {
  it("covers a file exactly and a folder with everything below it", () => {
    const rules = ["backend/config/content-policy.js", "Personale/", "./frontend/legal.html", ".env", "docs"];
    const changed = [
      "backend/config/content-policy.js",
      "backend/config/content-policy.js.bak",
      "backend/config/facets.js",
      "Personale/notes.md",
      "PersonaleX/a.md",
      "frontend/legal.html",
      ".env",
      ".env.example",
      "docs/a/b.md",
      "docs.md"
    ];
    expect(touchedProtectedPaths(changed, rules)).toEqual([
      "backend/config/content-policy.js",
      "Personale/notes.md",
      "frontend/legal.html",
      ".env",
      "docs/a/b.md"
    ]);
  });

  it("protects nothing by default and says so to the agents", () => {
    const project = ProjectConfigSchema.parse({});
    expect(project.protected_paths).toEqual([]);
    expect(touchedProtectedPaths(["any.js"], project.protected_paths)).toEqual([]);
    expect(describeProtectedPaths(project.protected_paths)).toBe("none");
    expect(describeProtectedPaths(["a.js", "dir/"])).toBe("`a.js`, `dir`");
  });
});
