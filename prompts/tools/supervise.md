{% if role == "main" %}
Use `inspect` with the exact `teamName` and `reportId` to compare a report with current job evidence and goal sources. Other teams' records may be visible without ownership or live verification.

Use `feedback` on your own active run with the same pair, `summary`, `evidence` and `decision`: `confirm` means read, `adjust` gives advice. No prior inspection is required.
{% else %}
Use `report` to notify the owning Main. Give a concise `summary`, 1–6 observations or references in `evidence` and the next owner or decision in `next`. For a final report include `git.state`: `committed` with the full `commit` ID, `no_change` for no net change, `not_committed` for intentionally uncommitted work or `blocked` for an unsafe or uncertain result. This tool never runs or verifies Git.
{% endif %}

Job activity captured in a report is historical. Check the board for current activity and goal revisions. Reports and advice require no acknowledgment and do not authorize changes or record user instructions.
