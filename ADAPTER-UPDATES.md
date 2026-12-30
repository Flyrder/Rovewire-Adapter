# Adapter updates

Use the release workflow described in [README](README.md). Windows x64 clients fetch
https://github.com/Rovewire/Rovewire-Adapter/releases/latest/download/index.json
and verify its Ed25519 signature before using any entry. For a known adapter ID
and a six-part numeric version, the only download location is
https://github.com/Rovewire/Rovewire-Adapter/releases/download/v<version>/<id>-windows-x64-v<version>.zip.
Windows ARM64 clients fetch `index-arm64.json` from the same release and use
`<id>-windows-arm64-v<version>.zip`. Require the signed payload format
`rovewire-windows-arm64-r3-v1` on ARM64. Never fall back to another architecture.
The bundled catalog pins the adapters shipped with the desktop build. A
supported adapter missing from that catalog can be installed using its signed
index entry. For its first offline install, put the matching signed
index file for the chosen architecture beside the ZIP and select the ZIP in the desktop app.

Build one archive per architecture per registered adapter after updating the package and
adapter manifests. The [release registry](scripts/adapter-ids.mjs) currently
contains 15 adapter IDs.
Put ARM64 build outputs under `arm64/` in the x64 staging directory.
Run `scripts/sign-updates.mjs --dual` with the archive directory, a JSON plan keyed by
adapter ID (version and notes), and a new output directory. Supply the signing
key through ADAPTER_INDEX_SIGNING_KEY. The signing process verifies the archive
and sidecar, rejects version mismatches and signs the original size and SHA-256
without repacking. Verify the staged assets with scripts/verify-index.mjs
using index.json, keys/adapter-index-public.pem and the release directory.
Repeat with `--arch arm64` and `index-arm64.json`.
Publish only after checking the draft downloads. Never replace a published ZIP.
Distribute overlapping trusted public keys before rotating the signing key.

The index envelope contains `payload` and `signature` (base64). The payload is JSON
with format `rovewire-windows-x64-r3-v1` and adapters keyed by ID. An entry binds
version, notes, size_bytes and sha256. The protocol permits no download URL,
entry point or command from the index. Packages use canonical stored ZIPs up to
64 MiB. Clients ignore unknown agents and never install updates automatically.
