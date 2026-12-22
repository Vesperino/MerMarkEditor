# Release v0.8.9 — Table of contents side panel, PDF orientation, and Marp diagrams

## Features

- Choose Portrait or Landscape under Orientation in the Print / PDF window on Windows and Linux (#166)
- Display Mermaid diagrams in Marp presentations, both in Present mode and in files saved with Export .html, instead of plain code blocks (#166)
- Switch the table of contents between Floating index and a Side panel with the full document structure in Settings → Appearance → Table of contents, or use the quick Show as side panel and Show as floating index toggles (#198)
- Move the table of contents panel to the Left or Right side of the window with the new Panel position option, shown under Table of contents in Settings → Appearance when Side panel is selected (#194)
- Turn off Load web images in Settings → General (on by default) to stop loading images from the web and show a placeholder box with the image address instead
- Install MerMark on Linux (x86_64 only) from the `.flatpak` bundle attached to this release using `flatpak install --user MerMark.Editor_0.8.9_x86_64.flatpak` (the GNOME runtime downloads automatically from Flathub). This package does not update itself: to update, download a newer `.flatpak` file and install it again (#166)

## Bug fixes

- Fix links to in-document anchors written as `<a id="...">` or `<a name="...">` not working (#199)
- Fix files starting with a dot and files inside hidden folders like `.claude` failing to open or save on Linux
- Fix closing the window only checking the active pane for unsaved changes, so MerMark now prompts for unsaved tabs across all panes
- Fix file save errors going unreported, so MerMark now shows a message whenever saving fails
- Fix autosave overwriting files that were modified on disk outside MerMark
- Fix Cmd+Q and Quit MerMark Editor on macOS closing immediately without asking about unsaved changes, so MerMark now prompts to save, discard, or cancel for each window (quitting from the Dock, logging out, or shutting down still does not prompt)
- Fix tabs losing their unsaved asterisk when you switch to another tab and back, which could cause MerMark to skip asking about those changes when closing

## Changes

- MerMark no longer forces software rendering on Linux, which may help with distorted or garbled windows on some systems; start the app with `MERMARK_SOFTWARE_RENDERING=1` to restore the previous behavior (#189)
- Links inside Mermaid diagrams now ask for confirmation before opening, matching other links in your document
- Mermaid diagrams no longer support `click` callbacks, or `themeCSS` and `fontFamily` settings inside a diagram's init block
- Marp presentations viewed in the app (live preview and Present mode) no longer load remote stylesheets and fonts, scripts, or embedded content such as iframes, while files saved with Export .html keep them unchanged
- Images from network share paths and image files larger than 50 MB are no longer loaded
- Security hardening across the app
