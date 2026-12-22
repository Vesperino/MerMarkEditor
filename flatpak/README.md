# Flatpak

Files for packaging MerMark Editor as the Flatpak `io.github.Vesperino.MerMarkEditor`: a `.flatpak` file attached to GitHub releases, and a manifest prepared for Flathub.

| File | Purpose |
|------|---------|
| `io.github.Vesperino.MerMarkEditor.yml` | Manifest. Builds the app from source on the GNOME 51 runtime. |
| `build-bundle.sh` | Builds the single-file `.flatpak` bundle from the checked-out tree. |
| `cargo-sources.json` | Rust crates for the offline build, generated from `src-tauri/Cargo.lock`. |
| `node-sources.json` | npm packages for the offline build, generated from `pnpm-lock.yaml`. |
| `io.github.Vesperino.MerMarkEditor.metainfo.xml` | AppStream data: description, screenshots, releases. |
| `io.github.Vesperino.MerMarkEditor.desktop` | Launcher, `.md` association and the `mermark://` scheme. |

The Tauri identifier stays `com.mermark.editor`, so settings and data live in the same folders as in the other Linux builds. The Flatpak id is different because Flathub only accepts ids it can verify, and `io.github.Vesperino.*` is verified through the GitHub account.

## How the build works

Flathub requires apps with public source code to be built entirely from source, so the manifest does not use the `.deb` from the releases.

- Runtime `org.gnome.Platform//51` (it ships `webkit2gtk-4.1`), SDK extensions `rust-stable` and `node24` on the matching freedesktop branch `26.08`.
- Sources: the git tag, `cargo-sources.json`, `node-sources.json` and the pnpm 11.3.0 tarball from the npm registry. The Node SDK extension has no pnpm, so the tarball is unpacked next to the sources and run with `node`.
- Steps: `pnpm install --offline --frozen-lockfile`, `pnpm build` (writes `dist/`), then `cargo build --release --offline --features tauri/custom-protocol`. The `custom-protocol` feature makes the binary load the built frontend instead of the dev server URL. The `tauri` CLI is not used.
- The binary is called `mdreader`. The desktop file, metainfo and icons are installed from this folder and from `src-tauri/icons`.
- Playwright browsers (used only by the e2e tests) are not downloaded: `node-sources.json` is generated with `--no-playwright-browsers`.
- The tray feature of Tauri is enabled in `Cargo.toml` but the app creates no tray icon, so `libayatana-appindicator` is not needed.

## Regenerating the sources files

Run this whenever `src-tauri/Cargo.lock` or `pnpm-lock.yaml` changes, and commit the results next to the manifest. Use the checkout of the tag you are about to publish.

```sh
git clone https://github.com/flatpak/flatpak-builder-tools.git
python3 -m venv venv && . venv/bin/activate
pip install ./flatpak-builder-tools/node aiohttp pyyaml tomlkit

python3 flatpak-builder-tools/cargo/flatpak-cargo-generator.py src-tauri/Cargo.lock -o flatpak/cargo-sources.json
flatpak-node-generator pnpm pnpm-lock.yaml -o flatpak/node-sources.json \
  --pnpm-store-version v11 --no-playwright-browsers \
  --node-sdk-extension org.freedesktop.Sdk.Extension.node24//26.08
```

`--pnpm-store-version v11` matches pnpm 11 with a version 9 lockfile. If the `packageManager` field in `package.json` changes, update the `pnpm-11.3.0.tgz` URL and checksum in the manifest as well. When the GNOME runtime moves on, change `runtime-version`, the two SDK extension branches and the `--node-sdk-extension` value together.

## Before every release

1. Tag the release, then put the commit sha of the tag into the `tag:` and `commit:` lines of the manifest.
2. Add a `<release>` entry to the metainfo.
3. Regenerate the two sources files if a lockfile changed.

## Build and test locally

```sh
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak install --user flathub org.flatpak.Builder org.gnome.Platform//51 org.gnome.Sdk//51 \
  org.freedesktop.Sdk.Extension.rust-stable//26.08 org.freedesktop.Sdk.Extension.node24//26.08
cd flatpak
flatpak run org.flatpak.Builder --user --install --force-clean build io.github.Vesperino.MerMarkEditor.yml
flatpak run io.github.Vesperino.MerMarkEditor
flatpak run --command=flatpak-builder-lint org.flatpak.Builder manifest io.github.Vesperino.MerMarkEditor.yml
flatpak run --command=flatpak-builder-lint org.flatpak.Builder appstream io.github.Vesperino.MerMarkEditor.metainfo.xml
flatpak run --command=flatpak-builder-lint org.flatpak.Builder builddir build
```

## Bundle file for GitHub releases

`build-bundle.sh` builds the checked-out tree (not the tag in the manifest) and writes `MerMark.Editor_<version>_x86_64.flatpak`, with the version from `package.json`. The `build-flatpak` job of the release workflow runs the same script and attaches the file to the release; if that job fails, the rest of the release is published anyway.

It needs Linux x86_64 with `flatpak`, `flatpak-builder`, `git` and `python3`, and about 10 GB of free space for a first build. Runtime, SDK and extensions are installed from Flathub into the user installation.

```sh
bash flatpak/build-bundle.sh --work-dir ~/flatpak-work --output-dir ~/flatpak-out
flatpak install --user ~/flatpak-out/MerMark.Editor_<version>_x86_64.flatpak
```

In a git checkout the script copies the tracked files as they are in the working tree (untracked files are left out). Without git metadata, for example in a `git archive` export, it copies the folder without `node_modules`, `dist`, `src-tauri/target` and `.git`. Build on a Linux filesystem, not on a mounted Windows drive. The work directory keeps the downloaded sources for the next build; the app itself is compiled again each time.

The bundle has no update remote. It names Flathub as the place to get the GNOME runtime, and a new version is installed by installing the newer file.

## Submit to Flathub

1. Fork https://github.com/flathub/flathub with "Copy the master branch only" unchecked.
2. `git clone --branch=new-pr git@github.com:<you>/flathub.git && cd flathub`
3. `git checkout -b add-mermark-editor new-pr`
4. Copy the manifest, `cargo-sources.json`, `node-sources.json` into the repository root (not this README, not the metainfo or desktop file, which come from the source tree), then commit and push.
5. Open a pull request against the `new-pr` branch titled `Add io.github.Vesperino.MerMarkEditor`.
6. Answer review comments in the same PR. Comment `bot, build` to start a test build.

Flathub forbids AI-generated manifests and AI-written PR descriptions, commit messages and replies, and requires disclosure of AI-generated material in the app or its packaging. Write the PR text yourself and disclose accordingly.

After the PR is merged, Flathub creates `flathub/io.github.Vesperino.MerMarkEditor` and invites you as a maintainer.

## Updates

- The manifest points at a release tag. For a new release, change `tag` and `commit`, regenerate the sources files if a lockfile changed, and add the `<release>` entry.
- Flathub's external data checker has nothing to watch any more, because there is no `.deb` source. The `x-checker-data` block with `is-main-source` was removed. A `type: git` source can use `x-checker-data` of type `git` with `tag-pattern` if you want automatic version PRs, but the lockfile-derived sources files still have to be regenerated by hand.
- The in-app updater is turned off inside the Flatpak. Settings -> Updates says to update through the software center or with a newer `.flatpak` file.

## Permissions

| Permission | Why |
|------------|-----|
| `--socket=wayland` | Window on Wayland sessions. |
| `--socket=fallback-x11` | Window on X11 sessions; not granted when Wayland is available. |
| `--share=ipc` | Shared memory that X11 rendering needs. |
| `--device=dri` | GPU rendering in WebKitGTK. |
| `--share=network` | See below. |
| `--filesystem=home` | See below. |

### Why `--filesystem=home`

The file chooser portal grants single files or folders that the user picks. The editor also opens paths that nobody picked in a dialog, and works on the files around a document:

- a file named on the command line (`flatpak run io.github.Vesperino.MerMarkEditor notes.md`), links from one document to another, and tabs and workspaces restored after a restart,
- the workspace tree, including creating, renaming and deleting files in it,
- images referenced by relative paths next to the document, and pasted images copied into a folder beside it,
- saving: a temp file is created next to the document and renamed over it, so access to the single file is not enough,
- watching open files for changes made by other programs.

A narrower grant such as `xdg-documents` would break all of this for documents kept elsewhere in the home folder. Files outside the home folder (other drives, `/media`, `/mnt`) are not covered. A file opened there through the file chooser comes through the document portal, where the points above are limited. A user can add a folder with `flatpak override --user --filesystem=/path io.github.Vesperino.MerMarkEditor`.

### Why `--share=network`

Without it the sandbox has no network at all, including `localhost`:

- the AI assistant cannot reach Ollama or an OpenAI-compatible server, local or remote,
- images from the web in documents do not load (there is a setting to turn them off),
- slide themes that load web fonts fall back to local fonts.

Opening a link in the browser goes through a portal and does not need this permission. The app does not use the network to update itself in the Flatpak.

The single-instance D-Bus name is `io.github.Vesperino.MerMarkEditor.SingleInstance`. A Flatpak app can own names under its own id, so `--own-name` is not needed.

Claude Code and Codex CLI are not reachable through `flatpak-spawn --host`. That would need `--talk-name=org.freedesktop.Flatpak`, which lets the app run any command on the host and is rarely accepted on Flathub. Settings -> AI explains this in the Flatpak build. Ollama and OpenAI-compatible servers work over the network.
