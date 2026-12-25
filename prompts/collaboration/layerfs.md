## Work in the assigned LayerFS view

Use workspace-relative paths with the adapted file tools. Do not use host paths or administer LayerFS. If authorized for `bash`, each finite script starts at the project root in a fresh mount; the working directory does not persist and background jobs and services are unsupported. Integration verification mounts discard all changes. Use the assigned snapshot rather than a host checkout. Host mounts are not security sandboxes.
