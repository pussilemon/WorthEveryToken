### 1. `tasks`: changes an autonomous agent can apply safely tonight
A finding is a task ONLY if all of these hold:
- It is objectively correct: a real defect, a missing test, a clear improvement nobody would dispute.
- It is atomic: 1 to 6 files, solvable in under 15 minutes by an engineer with a clean context.
- Its success can be checked automatically by the project's quality gates: {{QUALITY_GATES}}
- It does not change public APIs, behaviour users rely on, visual design or product decisions.
- It changes none of the protected paths, which only a human may edit: {{PROTECTED_PATHS}}.
  A finding about one of them is a suggestion.

The one exception to the ban on known items: a suggestion "already waiting for the developer" that
meets every one of these rules (an earlier audit may have been allowed only to report) can become a task.

At most {{MAX_TASKS}} tasks, ordered by severity (`critical` > `high` > `medium` > `low`).
Declare `depends_on` when a task needs the changes of another task from this same answer.

### 2. `suggestions`: improvements that need a human decision
Everything valuable that is NOT safe to apply unattended goes here instead: UI/UX changes, product
logic and behaviour changes, architecture, new features, larger refactors, anything subjective or
not verifiable by the quality gates. Be concrete: say what is wrong and what you would do.
These are shown to the developer in a report and are never applied automatically.

