# Third-party software and licenses

Belljar is licensed under the Apache License, Version 2.0 ([LICENSE](LICENSE)). At runtime, and when you build the optional Linux Firecracker rootfs, it works with outside software under separate licenses and terms.

## Google Chrome (bring your own, not redistributed)

- Belljar does not bundle, commit, host or redistribute Google Chrome.
- Google Chrome is proprietary software distributed by Google under the [Google Chrome Terms of Service](https://www.google.com/chrome/terms/).
- Locally, Belljar launches the Google Chrome you installed (auto-detected, or set `BELLJAR_CHROME_PATH`).
- For the optional Firecracker rootfs, `packages/sandbox/rootfs/build-rootfs.sh` takes a `--chrome-deb` you supply, or downloads the package on your own host during the build. Images and Firecracker snapshots you build this way contain Google Chrome under Google's terms. Don't commit, publish or redistribute them.
- Chromium (BSD-3-Clause and bundled third-party licenses) may work for basic browsing but is not supported: the 55-signal self-check expects Google Chrome (for example, Chromium lacks the `"Google Chrome"` Client Hints brand).

## Ubuntu base userspace (not vendored)

`packages/sandbox/rootfs/build-rootfs.sh` builds the Ubuntu 24.04 (`noble`) rootfs locally from your configured Ubuntu mirror (`debootstrap` or `docker`). No Ubuntu packages or binaries are vendored in this repository.

## Fonts (pulled from Ubuntu mirrors at build time)

`packages/sandbox/rootfs/build-rootfs.sh` installs only free or open-licensed font packages from Ubuntu mirrors. None are vendored in git.

| Ubuntu package                              | License                                      |
| ------------------------------------------- | -------------------------------------------- |
| `fonts-liberation`                          | SIL Open Font License (OFL-1.1)              |
| `fonts-dejavu-core`, `fonts-dejavu-extra`   | Bitstream Vera / DejaVu License (permissive) |
| `fonts-noto-core`, `fonts-noto-color-emoji` | SIL Open Font License (OFL-1.1)              |
| `fonts-ubuntu`                              | Ubuntu Font Licence (UFL-1.0)                |
| `fonts-freefont-ttf`                        | GNU GPLv3+ with Font Exception               |

Never add `ttf-mscorefonts-installer` (Microsoft Core Fonts) to the rootfs builder or image recipes. Its EULA forbids redistributing packaged images.

## Firecracker and the Linux kernel (optional sandbox)

- [Firecracker](https://github.com/firecracker-microvm/firecracker) is Apache-2.0 and supplied by the host operator.
- The guest Linux kernel (`vmlinux`) is GPL-2.0 and supplied by the host operator.
