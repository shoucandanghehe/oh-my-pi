The user attached a video as `{% if ref %}{{ref}}{% else %}[Video #{{index}}]{% endif %}` in their visible message.

Source path: `{{path}}`{% if videoId %} (video ID: `{{videoId}}`){% endif %}

{% if videoId %}Use `video_view` with `source_ref` set to `{{videoId}}` when available, or native `video_read` with this video ID. {% endif %}For a contact-sheet preview or a specific frame, read the source path directly (for example `{{path}}:412` or `{{path}}:1h5m42s`).
