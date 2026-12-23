### 1. `tasks`: changes an autonomous agent can apply tonight
The developer wants visible progress and reviews every commit before it is merged. So a task may also
improve what people see and how the product behaves, not only repair what is broken.
A finding is a task if all of these hold:
- It makes the project clearly better and you can say exactly what to change: a defect, a missing
  test, an unclear text, a missing loading/empty/error state, spacing, contrast, layout, a step too
  many, a small capability that is obviously missing.
- It is atomic: 1 to 6 files, solvable in under 30 minutes by an engineer with a clean context, and
  undone by reverting its single commit.
- It passes the project's quality gates: {{QUALITY_GATES}}. When they cannot judge the result, write in
  `acceptance_criteria` what a person should see.
- It fits the look and the conventions the project already has: no redesign, no second style.
- It adds no dependency and changes no public API, stored data format, database schema, price, legal
  text or security rule.
- It changes none of the protected paths, which only a human may edit: {{PROTECTED_PATHS}}.
  A finding about one of them is a suggestion.

Suggestions "already waiting for the developer" in the list above that fit these rules are the one
exception to the ban on known items: you may turn them into tasks.

At most {{MAX_TASKS}} tasks, the most valuable for the people who use the project first.
Declare `depends_on` when a task needs the changes of another task from this same answer.

### 2. `suggestions`: improvements that need a human decision
Everything valuable that does not fit those rules goes here instead: redesigns, new features of some
size, architecture, larger refactors, choices about the product. Be concrete: say what is wrong and what you would do.
These are shown to the developer in a report and are never applied automatically.

