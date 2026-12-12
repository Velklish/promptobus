# Model selection fixtures

`snapshot.json` supplies two synthetic harness inventories. With an explicit request for `example-deep`, account coverage on `example` and an empty history, `test/model-routing.test.mjs` reproduces `decision.json` and `models.txt`. A named request leaves the outcome count at zero.

The Claude and Cursor adapter fixtures contain redacted client responses. Source reader tests construct isolated JSONL, BB event pages and an OpenCode SQLite database at runtime.
