---
'@contextvm/sdk': patch
---

Public announcements now include every page of a paginated list. When a `tools/list`, `resources/list`, `resources/templates/list` or `prompts/list` result has a `nextCursor`, the announcement manager requests the following pages and publishes one event with all the items and no `nextCursor`. Before, only the first page was published.
