# 0.2.9

- Notes that arrive through sync are no longer stamped on arrival. They get missing properties and the date tag at your first edit.
- A sync update to a note you have open no longer counts as an edit, and sync writes during an Obsidian CLI command are no longer counted as CLI edits.
- Notes created through `obsidian://new` keep their stamp again.
- Changed: new notes that other programs write to disk, or that plugins create without opening, are now stamped at your first edit instead of on creation.
- Changed: editing an older note without `created` or `type` now adds them. `created` comes from the file's creation time.
