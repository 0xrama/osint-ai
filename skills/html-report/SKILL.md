---
name: html-report
description: Render a reviewed OSINT AI case as a portable offline HTML brief with graph, timeline and citations.
---

From the repository root run `bun run validate runs/RUN/case.json` and `bun run report runs/RUN/case.json`. Correct invalid references in the case file. Keep the template reusable.

Open the resulting report.html offline. Check a citation against its source excerpt, inspect a graph link when available and review coverage. The HTML includes every evidence excerpt, even records omitted from the summary. Export opens the browser print dialog for a static brief. Return the HTML path and any unresolved coverage gaps.

Run report alongside the original archive.sqlite to verify indexed quotes and add archive coverage. The renderer generates citation links for findings without an explicit edge and marks differing included versions. Verify the Contradictions view when several versions are included. Generated links live only in the HTML.
