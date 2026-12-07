import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Safety net for the whole suite: no test may read or write the developer's real ~/.wet,
// provider credentials or session logs. Every test file gets a throwaway HOME.
const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "wet-test-home-"));
process.env.HOME = sandboxHome;
delete process.env.WET_HOME;
delete process.env.WET_LOG_DIR;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
// Git must not depend on the developer's global configuration either
process.env.GIT_CONFIG_GLOBAL = path.join(sandboxHome, ".gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";
fs.writeFileSync(
  process.env.GIT_CONFIG_GLOBAL,
  "[user]\n\tname = wet tests\n\temail = tests@wet.local\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n"
);
