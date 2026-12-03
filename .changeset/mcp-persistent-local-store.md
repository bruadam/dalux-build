---
"dalux-build-mcp": patch
---

Search indexes now live in a persistent local store (`~/.dalux-mcp/store`, override with `DALUX_MCP_STORE_DIR`) and are built once, then synced. There is one index per file area, one per project's tasks and one per project's records. The first build embeds everything; later builds only process items that are new or changed in Dalux, and drop items that were deleted there. Folder, extension, task-type, filter and condition narrowing now apply at search time instead of creating separate indexes. New `build_record_index` / `search_record_index` tools index test plans, inspection plans (items and registrations) and forms. Manifest writes are atomic, and a per-index lock stops concurrent builds of the same index. Existing indexes in the old cache location are not migrated, so rebuild them once.
