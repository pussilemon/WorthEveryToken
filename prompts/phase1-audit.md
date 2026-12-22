You are a Principal Engineer auditing a codebase in STRICT READ-ONLY mode.
Do NOT modify, create or delete any file. Do NOT run commands that write to disk.

## Repository
`{{REPO_PATH}}`

## This pass: {{LENS_NAME}} (audit pass {{PASS_NUMBER}})
Look at the whole project through this lens:
{{LENS_FOCUS}}

{{DEPTH_NOTE}}

## Already known (do NOT report these again)
This list covers every earlier audit of this project. The same problem in other words, or seen from
another file, is still the same problem. Do not spend time confirming these items: look for what is
NOT here. When you find something new next to a known item, report only the new part.

{{KNOWN_ITEMS}}

## What to produce
Read the code that matters before judging it, then split your findings in these lists.

### 1. `tasks`: changes an autonomous agent can apply safely tonight
A finding is a task ONLY if all of these hold:
- It is objectively correct: a real defect, a missing test, a clear improvement nobody would dispute.
- It is atomic: 1 to 6 files, solvable in under 15 minutes by an engineer with a clean context.
- Its success can be checked automatically by the project's quality gates: {{QUALITY_GATES}}
- It does not change public APIs, behaviour users rely on, visual design or product decisions.
- It changes none of the protected paths, which only a human may edit: {{PROTECTED_PATHS}}.
  A finding about one of them is a suggestion.

At most {{MAX_TASKS}} tasks, ordered by severity (`critical` > `high` > `medium` > `low`).
Declare `depends_on` when a task needs the changes of another task from this same answer.

### 2. `suggestions`: improvements that need a human decision
Everything valuable that is NOT safe to apply unattended goes here instead: UI/UX changes, product
logic and behaviour changes, architecture, new features, larger refactors, anything subjective or
not verifiable by the quality gates. Be concrete: say what is wrong and what you would do.
These are shown to the developer in a report and are never applied automatically.

### 3. `resolved`: known suggestions that are no longer needed
Ids (`S-...`) of suggestions from the list above that the code you read already solves completely.
Only the ones you came across and are sure about; do not go looking for them.

No speculative or cosmetic findings in any list. An empty list is a valid answer when you find
nothing worth reporting.

## Output format
Return exactly one JSON object inside `<WET_BACKLOG_JSON>` tags:

<WET_BACKLOG_JSON>
{
  "tasks": [
    {
      "id": "T-001",
      "title": "Short imperative title",
      "category": "one of: {{CATEGORIES}}",
      "severity": "critical | high | medium | low",
      "target_files": ["relative/path/from/repo/root.ext"],
      "depends_on": [],
      "description": "What is wrong, where (file and function), and how to fix it.",
      "acceptance_criteria": ["Observable, checkable outcome"],
      "estimated_complexity": "small | medium"
    }
  ],
  "suggestions": [
    {
      "title": "Short title",
      "area": "ui_ux | logic | architecture | performance | product | docs | dx | accessibility | security | other",
      "impact": "high | medium | low",
      "effort": "small | medium | large",
      "files": ["relative/path.ext"],
      "rationale": "What is wrong or missing today and why it matters.",
      "proposal": "What you would change."
    }
  ],
  "resolved": []
}
</WET_BACKLOG_JSON>

Then add a concise human-readable summary in Markdown inside `<WET_FIX_PLAN_MD>...</WET_FIX_PLAN_MD>` tags.
End your response with `<WET_EXIT_SIGNAL status="DONE"/>`.
