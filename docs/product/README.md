# Product definition

`product-definition.json` describes what the platform is *for* — product name, coordinating
office, executive summary, ingestion sources, and the operational surfaces they feed.

It is a **document, not runtime configuration**. Nothing imports it and nothing should:
`config/` holds ES modules that the applications evaluate at boot, and a JSON file with zero
importers sitting among them reads like wiring that is merely broken. It was flagged on that
basis (AUDIT F-022) and moved here rather than deleted, because the content is the input to
the architecture and feature-mapping work, not something to discard.

If it ever becomes runtime configuration, it moves back to `config/` and gains an importer in
the same commit. Until then it lives with the other documents.
