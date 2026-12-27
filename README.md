# WorthEveryToken (`wet`)

Turns the AI subscription quota you would lose at the next reset into reviewed work on your repository.

Subscriptions to coding agents (Claude Code, OpenAI Codex, Google Antigravity, Gemini CLI) come with
a quota that expires: what you have not used by the weekly reset is gone. `wet` watches that quota
and, in the last hours before it resets, while you are away, spends what is left on one repository:
it audits the code, fixes what it finds, proves each fix with the project's own checks and leaves
you a branch to review and a report to read. Your checkout is never touched.

---

## What happens

1. **A timer wakes `wet` every 15 minutes** (`wet watch`, run by systemd or cron). A tick that has
   nothing to do costs no tokens: reading the quota is free.
2. **It reads the quota** of the provider you chose and plans the waves that will use what is left,
   placed only in the **working hours** you chose (by default weekday nights and the weekend) and
   as late as possible, so the quota stays yours for as long as it can. Each rolling window holds a
   share of the weekly quota and the agent burns it at a measured speed; the plan simulates those
   windows cut by your hours, then starts one window early (`margin_windows`) in case you use the
   quota yourself in the meantime. The plan is worked out again at every tick, so it follows your
   own usage: a busy week brings the start forward, a quiet one leaves the quota to you longer.
3. **When it is time, and you are not working, a wave runs:**
   - **Audit (read-only).** The agent examines the repository through one *lens* per pass:
     correctness and security, then tests and maintainability, then product logic, UX and
     performance, or only the areas [you chose](#choosing-what-it-works-on). Findings that can be fixed and verified automatically become **tasks**;
     the others (UI/UX, product decisions, architecture, larger refactors) become **suggestions**.
   - **Fix.** Each task runs in its own Git worktree, isolated from your checkout and from the
     other tasks.
   - **Verify.** The project's checks (typecheck, lint, tests) run on the change. If one fails the
     agent gets the error and repairs its own work, a limited number of times. A change that cannot
     be made to pass is dropped and reported.
   - **Commit.** Verified changes are committed one by one to `ai-weekend-audit-YYYYMMDD`.
4. **When the rolling window runs out the wave stops** and `wet` waits for it to reset; the next
   wave carries on with the same backlog. This repeats until the quota is used, the audit finds
   nothing more to improve, or the reset is 20 minutes away.
5. **You review.** `.wet/REPORT-<branch>.md` lists every commit (what was found, what was done),
   every task that failed and why, and the suggestions that need your decision. Merge the branch,
   cherry-pick from it or delete it.

When the quota renews, a new cycle starts by itself with a fresh audit. Work from an earlier cycle
that you have not merged yet is built upon rather than redone.

### How it avoids asking for the same thing twice

`wet` keeps a memory of each repository, `.wet/memory.json`, that outlives the cycles:

- **Every audit is told what is already known**: the suggestions waiting for you, those you rejected,
  false positives and failed attempts of every cycle, plus the tasks of the current one.
- **The answer is checked too.** A finding that repeats a known one in other words is recognised by
  its files and wording, locally and without spending tokens. What it adds is noted on the original
  suggestion instead of listing it again.
- **Your decisions last.** `wet suggestions --reject S-004` and it is never raised again, nor done as a
  task; `--done` closes what you took care of. An audit that finds a suggestion already solved in the
  code closes it by itself.
- **Nothing paid for is lost.** Tasks the last cycle found but had no quota left to run come first in
  the next one. A task that failed gets a second chance in a later cycle, not a third.

Failures, false positives and closed suggestions are forgotten after 90 days, since code changes; open
and rejected suggestions stay. Finished tasks are not remembered: the audit sees them in the code.

### When other people commit in the meantime

`wet` works on its own branch, but the project does not stand still. At the start of a wave and before
every task it looks at the base branch, both your local one and the remote one it tracks (a plain
`git fetch`). When there are new commits it lets the running tasks finish, then:

- **merges them into the audit branch**, in a worktree of its own, and goes on only if the checks pass;
- **settles the conflicts with the agent** if there are any. Both changes are kept where possible; where
  they are not, or in doubt, people win. Protected and binary files always take the people's version.
  The files involved are named in the report, because they deserve a look;
- **gives up cleanly** if the result does not pass the checks, or if the new commits fail them by
  themselves: the merge is thrown away, the audit branch stays as it was, and `wet status` and the
  report say what was not merged and why. The tasks on the files in conflict wait, the others go on. It
  tries again once in the next wave (not if the agent said that a person has to decide), and whenever
  somebody commits again;
- **checks its own queue again.** A task on a file that has just changed is told who changed it and what
  for, and is dropped if it makes no sense any more. Tasks on files somebody committed to in the last
  three hours run last.

Your branches are never moved and nothing is ever pushed. `project.follow_base: false` turns all this off.

### What it will not do

- **Touch your checkout.** No checkout, stash, commit or file change in your working tree, whatever
  branch you are on and whatever you have uncommitted. All work happens in worktrees under `.wet/`,
  which is hidden from `git status` through the repository's private exclude file.
- **Spend the next cycle's quota.** Work stops 20 minutes before the reset, and stops at once if
  the provider renews the quota earlier than expected.
- **Guess.** If the reset time cannot be read from the provider and you have not confirmed one
  yourself, nothing runs (*fail-closed*).
- **Compete with you.** A wave does not start, and a running one stops after the current task,
  while you are using the provider's CLI in a terminal (you typed in it in the last
  `user_idle_minutes`; a session left open that nobody types in does not count, however much it
  redraws its screen) or working in the repository (uncommitted changes saved, or commits/checkouts
  made, in the last minutes). Outside the working hours you chose it only works when the quota is
  about to expire (`anytime_before_reset_hours`, 0 = never). When it has stepped aside for an hour
  or more, `wet status`, `wet doctor` and the menu say so and name the process or file in the way.
- **Run twice.** One provider and one armed repository per machine, one `wet` process at a time.
- **Apply what cannot be verified.** Suggestions are written to the report and never applied. Design
  and behaviour only change if you ask for it (`autonomy: bold`).
- **Edit what you protected.** Files and folders listed in `project.protected_paths` are named to
  the agents, and a task whose changes touch one is rejected and reported, whatever the agent did.
  The same goes for everything outside `work.paths`, when you set it.

---

## Install

Requirements: Node.js 20 or newer, Git 2.28 or newer, and one of the supported agent CLIs logged in
with a subscription. A C/C++ toolchain (`build-essential` on Debian/Ubuntu) is needed only for
`agy.use_pty`, which agy builds older than 1.5.25 require: without one the optional native module
`node-pty` is skipped at install and everything else works.

```bash
git clone https://github.com/pussilemon/WorthEveryToken.git
cd WorthEveryToken
pnpm install
pnpm run build
npm link            # puts `wet` on your PATH
```

## Quick start

```bash
cd /path/to/repo
wet
```

The first time, `wet` asks which subscription to use, which model does the work, the hours it may
work, whether to install the background watcher, whether to work on this repository and on what.
Enter accepts the suggestion each time; then it tells you when the first wave is planned and
everything else happens by itself. A provider that does not report its quota adds one question: the
day and time your subscription resets.

On a machine that is already set up, `wet` opens a menu with the state of your quota. Enter arms the
repository you are in, after asking what to work on; the same menu changes that choice, pauses,
disarms, shows the plan and the report, and changes the settings.

Everything is also available without the menu:

```bash
wet arm             # work on the repository of the current directory
wet probe           # quota as the provider reports it, and the plan
wet doctor          # checks that everything needed is in place
wet run --dry-run   # checks configuration, repository and quality gates; spends nothing
wet run             # one session right now, without waiting for the schedule
```

In the morning:

```bash
wet status                                   # what happened, what is planned
wet report                                   # the full report
git log --oneline main..ai-weekend-audit-20261207
git merge ai-weekend-audit-20261207          # or cherry-pick single commits
```

## Choosing what it works on

When you arm a repository, or at any time from *Choose what wet works on here* in the menu:

- **What it looks for.** Everything (the suggestion), or bugs, security, design and UX, performance,
  tests and code quality; *Let me choose* offers every area, documentation and new ideas included.
  Up to three areas get an audit pass each, which goes deeper than the shared ones; more than three
  are grouped, so that a cycle covers them all.
- **What it may do.**

  | `autonomy` | |
  | :--- | :--- |
  | `safe` | Changes what is surely right and can be checked; the rest becomes suggestions |
  | `bold` | Also improves what users see and how it behaves, one small commit each. No redesigns, new dependencies, changes to public APIs or to stored data |
  | `report` | Changes nothing: every finding goes to the report |

- **Where, and what else it should know** (under *Let me choose*). Only some folders, files it must
  never touch, notes in your own words ("keep every text in Italian"), the branch it starts from.

If you are not on the default branch, `wet` asks which of the two it should improve.

The answers are saved in `<repo>/.wet/config.yaml`, which Git does not see: your files and your
colleagues are not affected. They apply from the next wave. What was already found and is not part of
the new choice stays in the queue. To share a choice with the project, write the same `work` section
in `wet.config.yaml`.

## Commands

| Command | What it does |
| :--- | :--- |
| `wet` | First run: guided setup, including the model and the hours wet may work, with a preview of the week and of the plan. Afterwards: a menu to arm, choose what to work on, run now, see the plan and the report, pause, disarm, change settings (model and working hours included) |
| `wet arm [--force]` | Make the current repository the one to work on. Arming it twice changes nothing; `--force` replaces another repository, or starts this one's cycle over |
| `wet disarm` | Stop working on the armed repository (a running wave is stopped) |
| `wet pause` / `wet resume` | Keep the repository armed but start no waves (a running wave ends after its current task) |
| `wet probe [--json]` | Read the quota and show the working hours and the plan |
| `wet status` | Schedule, last known quota and backlog, without calling the provider |
| `wet report` | Write and print the report of the current cycle |
| `wet suggestions [ids] [--reject ids] [--done ids] [--reopen ids] [--all]` | List the improvements waiting for your decision (with ids: their details), or record what you decided |
| `wet doctor` | Check provider CLI, quota probe, watcher, armed project, quality gates and whatever would keep a wave from starting now |
| `wet init [--force]` | Write a `wet.config.yaml` with the quality gates that were detected |
| `wet audit [--max-tasks N]` | One read-only audit pass: findings go to the backlog, no code is changed |
| `wet run [--dry-run] [--workers N] [--max-passes N] [--max-budget USD] [--model NAME]` | A session right now, ignoring the schedule and the working hours |
| `wet watch [--ignore-activity]` | One tick of the background watcher (what the timer runs) |
| `wet service install\|uninstall\|status` | Manage the background watcher |
| `wet cleanup` | Remove worktrees and temporary branches left by an interrupted run |

`watch`, `run` and `audit` describe what they are doing on stderr (`-v` for more); the other
commands print only their result. `wet watch` prints one line, `ACTION: reason`, and exits with 1
when the tick hit an error.

## Providers

One provider is active per machine (`wet` → Settings, or `provider:` in `~/.wet/config.yaml`).

| Provider | How the quota is read |
| :--- | :--- |
| `claude` (Claude Code) | `claude -p "/usage"`, which costs no tokens; rate-limit events of running sessions |
| `codex` (OpenAI Codex CLI) | Rate-limit snapshots that Codex writes to its local session files |
| `agy` (Google Antigravity CLI) | `agy usage --json` |
| `gemini` (Gemini CLI) | Not reported by the CLI: confirm your reset day and time in Settings |
| `custom` | The output of your own `usage_cmd` (see below) |

agy names each model together with its reasoning effort (`gemini-4-neon-xhigh`) and rejects an
`--effort` that does not match: with agy, `reasoning_effort` picks the variant of the model (the
strongest one up to the effort asked for; Gemini has no `max`, so `max` means `xhigh`).

agy also has a quota per group of models: one for Gemini, one for Claude and GPT. With
`model_override: auto` wet starts with the best model and goes on with another group when the first is
spent, if that group is already in use in this cycle. A model chosen by name uses only its own group;
the setup shows which quota each model draws from.

Whenever the quota cannot be read, `wet` falls back on the last successful reading (up to a day
old) and then on a reset schedule you confirmed in *Settings → Configure manual weekly reset
fallback*. Without either it stays fail-closed.

How much of the cycle one rolling window burns starts from a preset and is then measured on your
own usage, so the plan gets more accurate from the second window on.

### Custom provider

Any headless agent CLI can be driven through `custom_provider` in `~/.wet/config.yaml`:

```yaml
provider: custom
custom_provider:
  binary: my-agent
  audit_args: ["--read-only", "--prompt", "{{PROMPT}}"]   # read-only audit pass
  exec_args: ["--yes", "--prompt", "{{PROMPT}}"]          # task and repair sessions
  usage_cmd: "my-agent usage"                              # optional: prints the quota
```

`{{PROMPT}}` is replaced by the prompt; without it the prompt is written to the command's standard
input. The command runs inside the worktree it has to work in and must end its answer with the
markers the prompts ask for (`<WET_EXIT_SIGNAL status="DONE"/>`). `usage_cmd` can print lines such
as `5-hour limit: 12% used · Resets in 3h 10m` and `Weekly limit: 40% used · Resets Mon 08:00`.

## The background watcher

```bash
wet service install     # systemd --user timer, or a crontab entry where systemd is not available
wet service status
wet service uninstall
journalctl --user -u wet-watch.service -n 50    # what the last ticks did
```

One `~/.wet` keeps one repository armed with one provider. To have a second one at the same time (say
one repository on `agy` and another on `claude`), give it a directory of its own: every command run
with `WET_HOME=~/.wet-claude` uses that configuration, that armed repository and a separate watcher
(`wet-watch-claude`), and leaves the first one alone.

The watcher runs the compiled program, so build first (`pnpm run build`). On a machine you only
reach through SSH, let the timer run while you are logged out: `loginctl enable-linger $USER`.

## Configuration

### Machine-wide: `~/.wet/config.yaml`

Written by the first run of `wet`. Every key is optional; these are the defaults.

```yaml
provider: claude                 # claude | codex | agy | gemini | custom
model_override: auto             # auto = the provider's best model
reasoning_effort: max            # max | xhigh | high | medium | low

schedule:
  target_weekly_burn_pct: 99             # stop when this much of the cycle quota is used
  hard_stop_before_reset_minutes: 20     # no work in the last minutes before the reset
  sub_window_stop_pct: 95                # start no new task once the rolling window is this full
  window_hours: 5                        # length of the rolling window when the provider does not say
  wave_buffer_minutes: 15                # slack added to the planned start
  user_idle_minutes: 15                  # how long you must be away from the provider's CLI
  watcher_interval_minutes: 15
  timezone: local                        # or an IANA name such as Europe/Rome
  margin_windows: 1                      # finish this many rolling windows before the reset, in case of surprises
  work_hours:                            # when wet may work; every other hour is left to you
    weekdays: ["22:00-08:00"]            # one or more ranges, "00:00-24:00" for all day, [] for never
    weekend: ["00:00-24:00"]
    # mon: ["20:00-24:00"]               # a day of its own overrides weekdays/weekend
    anytime_before_reset_hours: 6        # in the last hours before the reset any hour will do, 0 for never
    # shared:                            # hours in which wet works too, but leaves you a part of each window
    #   weekend: ["06:00-15:00"]         # weekdays / weekend, none by default
    #   window_pct: 50                   # nothing new is started once the rolling window is this full
  # For providers that do not report their quota: your reset, confirmed by you
  fallback_schedule_confirmed: false
  fallback_weekly_reset_day: mon
  fallback_weekly_reset_time: "08:00"

execution:
  max_parallel_workers: 1          # tasks that touch different files can run in parallel
  max_tasks_per_audit: 25
  max_audit_passes_per_cycle: 6    # each pass looks through the next lens
  max_retries_per_task: 3          # repair attempts when a check fails
  max_consecutive_failures: 3      # failed tasks in a row before the wave stops
  task_timeout_sec: 1800
  audit_timeout_sec: 2700
```

### Per project: `wet.config.yaml`

Optional. `wet init` writes one with the checks it detected; [`wet.config.example.yaml`](wet.config.example.yaml)
documents every key, `work` included. What you choose in the menu goes to `.wet/config.yaml` and wins
over the same keys of this file, except that `protected_paths` add up. The part that matters most is `quality_gates.commands`: the checks a change
must pass. Without a configuration they are detected from the toolchain:

| Project | Checks |
| :--- | :--- |
| `package.json` | the `typecheck`, `lint` and `test` scripts that exist (through pnpm, yarn or npm) |
| `pyproject.toml` | `ruff check .`, `mypy .`, `pytest` |
| `go.mod` | `go vet ./...`, `go test ./...` |
| `Cargo.toml` | `cargo check`, `cargo test` |

A check that already fails before `wet` changes anything is switched off for the cycle and named in
the report. A repository with no checks at all can still be worked on, but nothing is verified:
`wet arm` and `wet doctor` say so.

### Files

| Where | What |
| :--- | :--- |
| `~/.wet/config.yaml` | Machine-wide configuration |
| `~/.wet/state.json` | The armed repository, its schedule and the last quota reading |
| `~/.wet/calibration.json` | Measured burn rate per provider |
| `~/.wet/logs/wet.log` | Everything `wet` did, in detail |
| `<repo>/.wet/config.yaml` | What you chose in the menu for this repository, on this machine only |
| `<repo>/.wet/tasks.json` | The backlog of the current cycle (tasks and suggestions) |
| `<repo>/.wet/memory.json` | What is remembered from one cycle to the next: suggestions with your decisions, failures, false positives |
| `<repo>/.wet/tasks-completed-*.json` | The backlogs of finished cycles (the memory can be rebuilt from them, except your decisions) |
| `<repo>/.wet/REPORT-<branch>.md` | The report, rewritten after every wave |
| `<repo>/.wet/logs/` | Transcripts of the agent sessions |
| `<repo>/.wet/worktrees/`, `<repo>/.wet/audit-head/` | Working copies, removed when a wave ends |

Environment variables: `WET_HOME` moves `~/.wet` elsewhere, `WET_LOG_DIR` moves the log,
`WET_LOG_LEVEL` (`debug`, `info`, `warn`...) sets how much is shown on the terminal. `CLAUDE_CONFIG_DIR`
and `CODEX_HOME` are honoured when the provider's own state is not in its usual place. The watcher
is installed with the values they have at that moment.

## When something is wrong

- `wet doctor` names what is missing.
- `wet status` shows the last decision of the watcher, the last error and, when wet keeps
  stepping aside, since when and for what (a session of the agent left open, for instance).
- `~/.wet/logs/wet.log` and `<repo>/.wet/logs/` have the details.
- After three waves in a row that produced nothing, `wet` gives up for the cycle instead of burning
  quota on failures; in between it waits longer each time.
- `wet cleanup` removes leftovers of a run that was killed; the next wave also recovers by itself.

## Development

```bash
pnpm run typecheck    # strict TypeScript, sources and tests
pnpm run lint         # ESLint, no warnings allowed
pnpm test             # unit, integration and end-to-end tests
pnpm run build        # compile to dist/
```

The tests drive the interactive menu through `node-pty`, so they need the C/C++ toolchain. They never
call a real provider and never touch `~/.wet` or the machine's services: every
test file gets a throwaway home, and the end-to-end tests drive the real command line against a
scripted provider (`tests/fixtures/fake-provider.mjs`) with a quota that runs out.

## License

MIT
