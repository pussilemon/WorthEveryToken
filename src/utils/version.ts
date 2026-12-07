import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | null = null;

/** Version of the installed package, read from package.json (works from `dist/` and from `src/`). */
export function getVersion(): string {
  if (cached) return cached;
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const candidate of [path.resolve(here, "../../package.json"), path.resolve(here, "../package.json")]) {
      if (!fs.existsSync(candidate)) continue;
      const pkg = JSON.parse(fs.readFileSync(candidate, "utf-8"));
      if (pkg?.name === "worth-every-token" && typeof pkg.version === "string") {
        cached = pkg.version as string;
        return cached;
      }
    }
  } catch {
    // Fall through
  }
  cached = "0.0.0";
  return cached;
}
