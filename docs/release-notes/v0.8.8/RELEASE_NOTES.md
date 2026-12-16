# Release v0.8.8 — Optional Git bar and macOS fixes

Thanks to @tobiasgrossmann, @zkendall, @Arcac07, and @GG-O-BP for their contributions.

## Features

- Work with Git from the workspace sidebar, where nothing is fetched, pulled, committed or pushed until you click: turn on the Git bar in Settings → General (off by default) to switch branches, update only when you click Sync, choose which files to Commit, and confirm before every Push (#188)

## Bug fixes

- Fix Markdown files not showing up in MerMark when opened from Finder on macOS by double-click or Open With (#196)
- Fix Markdown files in hidden folders like `.claude` failing to open or save on macOS (#196)
- Fix Code + Preview jumping back to the top when you turn it on or off, so both panes stay where you were reading (#193)
- Fix local images not showing in the Print / PDF window or saved PDFs on Linux and macOS (#197)
- Fix automatic updates on macOS failing with a signature error (#195)
