# Climb stack landing qualification

[FOR-40](https://linear.app/outfitter/issue/FOR-40) qualifies Forge's live gate with Climb as its consumer. The first trial uses a two-layer stack on Forge itself.

The lower layer adds this record and must pass the project checks and the required Forge gate. The upper layer carries a deliberate test failure. Climb must identify the passing prefix, land the lower pull request, and leave the failing upper pull request open.

Record both pull requests, their head and base revisions, Buildkite results, Forge gate results, Climb's preview and landing output, and the final GitHub state. After landing changes the upper layer's base or head, obtain fresh checks before drawing conclusions about the remaining layer.

This trial establishes one stack scenario. The remaining FOR-40 scenarios require their own live evidence.
