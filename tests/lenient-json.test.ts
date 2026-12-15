import { describe, expect, it } from "vitest";
import { parseLenientJson, repairJsonText } from "../src/utils/lenient-json.js";
import { parseAuditOutput } from "../src/core/audit.js";
import { parseDigest } from "../src/adapters/agent-adapter.js";

describe("lenient JSON from models", () => {
  it("keeps a lone backslash as a character instead of failing the whole answer", () => {
    // Written by agy in a real audit: a regex inside a JSON string, with one backslash
    const text = '{"description": "digits /^\\d+$/ and C:\\Users", "ok": "a\\"b\\\\c\\n\\u00e9"}';
    expect(() => JSON.parse(text)).toThrow();
    expect(parseLenientJson(text)).toEqual({ description: "digits /^\\d+$/ and C:\\Users", ok: 'a"b\\c\né' });
  });

  it("accepts raw line breaks and tabs inside strings", () => {
    expect(parseLenientJson('{"summary": "line one\nline\ttwo"}')).toEqual({ summary: "line one\nline\ttwo" });
  });

  it("leaves valid JSON alone and still rejects what is not JSON", () => {
    const valid = '{"a": "x\\\\d", "b": [1, 2]}';
    expect(repairJsonText(valid)).toBe(valid);
    expect(parseLenientJson(valid)).toEqual({ a: "x\\d", b: [1, 2] });
    expect(() => parseLenientJson("{ not json }")).toThrow();
  });

  it("saves an audit and a digest that contain a regex", () => {
    const audit = `<WET_BACKLOG_JSON>
{"tasks": [{"title": "Validate the port", "category": "bug", "severity": "high", "target_files": ["stats.js"],
  "description": "Use /^\\d+$/ before parseInt and reject anything else, with a unit test.", "acceptance_criteria": ["npm test passes"],
  "estimated_complexity": "small"}], "suggestions": []}
</WET_BACKLOG_JSON>
<WET_EXIT_SIGNAL status="DONE"/>`;
    const parsed = parseAuditOutput(audit, { maxTasks: 5 });
    expect(parsed?.tasks.map((t) => t.title)).toEqual(["Validate the port"]);
    expect(parsed?.tasks[0]?.description).toContain("/^\\d+$/");

    const digest = parseDigest('<WET_DIGEST>{"files_changed": ["stats.js"], "summary": "Ports match /^\\d+$/ now", "tests_added": 1}</WET_DIGEST>');
    expect(digest?.summary).toBe("Ports match /^\\d+$/ now");
  });
});
