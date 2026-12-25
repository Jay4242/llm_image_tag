# LLM Image Tag Plugin

This Stash plugin suggests tags for image files using a vision-capable LLM (OpenAI-compatible API).

Features
- Adds a UI dropdown action on the image page: "Tag image (LLM)".
- Adds a list-page dropdown action on `/images`: "Auto-tag images (LLM)…" for batch tagging.
- Supports batch tagging a background job with progress, cancellation, and auto-applied tags (no per-item review).
- Sends the image to your configured LLM endpoint and displays suggested tags in a selection modal.
- Streaming SSE support with live "thinking" and output progress in the modal.
- Matches suggested tags against existing database tags; aliases resolve to their parent tag.
- Provides the LLM with existing database tags as context (excluding tags with `ignore_auto_tag`).
- Automatically converts WebP images to PNG before sending to the LLM.
- Applies selected tags to the image via GraphQL mutations (creates new tags as needed).
- Registers as a task via `window.registerTask` for task-compatible UIs.

Notes
- This version applies suggested tags to the image via GraphQL mutations from the JS frontend.
- The Python backend requires **Pillow** for WebP-to-PNG conversion (`pip install Pillow`).
- The plugin writes intermediate results to a `results/` directory (served as plugin assets for the UI).
  - Streaming progress files are deleted immediately once the final result is written.
  - Batch runs write a `batch_<request_id>.json` status file that is updated after each image until `finished: true`.
  - Completed result files (including batch status files) are automatically cleaned up on the next plugin run if older than 1 hour.

Configuration (Settings)
- llmBaseUrl (env: LLM_BASE_URL; default http://localhost:11434/v1)
- llmModel (env: LLM_MODEL; default gemma3:4b-it-q8_0)
- llmTemp (env: LLM_TEMP; default 0.7)
- llmMaxTokens (env: LLM_MAX_TOKENS; default -1)
- llmTimeout (env: LLM_TIMEOUT; default 3600)
- includeTagDescriptions (env: LLM_INCLUDE_TAG_DESCRIPTIONS; default true)
- autoDeselectNew (BOOLEAN; default false — starts suggestions that don't match an existing tag, badged "new", unchecked in the results modal)
- batchAllowCreateNewTags (BOOLEAN; default false — in batch mode, allow creating tags that don't match an existing tag name or alias; when off, only existing tags are applied)
- batchSkipAlreadyTagged (BOOLEAN; default false — in batch mode, skip images that already have at least one tag; default off tags every image in scope)
- zzdebugTracing (BOOLEAN; enables extra debug logging)

Configuration (Environment Variables)
- LLM_API_KEY: API key for authenticated LLM endpoints.
- LLM_TAG_PROMPT: Custom system prompt override for the tagging assistant.

Installation
1. Install the Python dependency: `pip install Pillow`.
2. Place this folder in your Stash plugins directory as `llm_image_tag`.
3. Reload plugins in the Stash UI.

Usage
- Open an image page and use the operations menu (three dots) to run "Tag image (LLM)", or use the registered task if your UI supports it.
- A modal will open showing LLM progress, then suggested tags with checkboxes. Select the tags you want and click "Apply Tags".
- Use the `Deselect new` button (next to "Select all" / "Clear") to uncheck suggestions that would create new tags, keeping only matches to existing tags.

Batch Tagging (List Page)
- Open `/images` (the main image list page; this action is not added to image detail or other sub-list pages) and use the operations menu (three dots) → "Auto-tag images (LLM)…".
- Target scope: if any image cards/rows are selected via their checkboxes, only those images are tagged; otherwise all image cards/rows rendered on the current page are tagged (grid and wall views included).
- A confirmation dialog shows how many images will be tagged and warns that tags are applied automatically without per-item review. It includes checkboxes for "Allow creating new tags" and "Skip already-tagged images", pre-filled from the plugin settings above; changing them in the dialog overrides the settings for that run.
- Starting runs one server-side background job (`mode: tag_image_batch`) that loops over the images sequentially, matches LLM tags to existing tags, creates tags when allowed, and applies them via GraphQL. You can close the tab while it runs.
- The dialog shows progress and counters, and can cancel the job via `stopJob(job_id)`. Per-image failures are recorded in the status file and do not abort the batch.
- Alias-only matches are applied to the alias owner tag id in batch mode (unlike the interactive single-image modal, which discards alias-only suggestions).
- The existing single-image "Tag image (LLM)" modal flow on image detail pages is unchanged.
