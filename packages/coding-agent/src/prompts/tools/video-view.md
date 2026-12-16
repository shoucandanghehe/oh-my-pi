Inspect an attached video locally. Use its video ID as `source_ref`; for a local path, call `read` once and reuse the returned reference.

`start` and `end` select seconds [start, end), defaulting to the first 10 minutes from start. Frames only by default; request `modalities: ["frames", "audio"]` for both, `["audio"]` to listen or `[]` for metadata. Use sparse fps for an overview (default 1), dense fps for detail. `resolution` caps the short side in pixels (default 360) or specifies exact width and height.

Each page contains up to 12 frames and 24 seconds of audio. To continue, copy `next_cursor` from the first text block into `cursor` and keep all other arguments unchanged.
