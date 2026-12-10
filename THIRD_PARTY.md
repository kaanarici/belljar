# Third-Party Software & Licensing Boundaries

Belljar itself is licensed under the **Apache License, Version 2.0** (`LICENSE`).
At runtime and during optional Linux Firecracker rootfs builds, it interacts with external software governed by separate licenses and terms.

## Google Chrome (Bring-Your-Own Binary — Not Redistributed)

- **Belljar does not bundle, commit, host, or redistribute Google Chrome.**
- Google Chrome is proprietary software distributed by Google under the [Google Chrome Terms of Service](https://www.google.com/chrome/terms/).
- Locally, Belljar launches a Google Chrome binary installed by the user (auto-detected or configured via `BELLJAR_CHROME_PATH`).
- For optional Linux Firecracker microVM rootfs builds, `packages/sandbox/rootfs/build-rootfs.sh` accepts a user-supplied `--chrome-deb` (or fetches the package on the user's own host during image build). **Images and Firecracker snapshots you build with Google Chrome contain Google Chrome under Google's terms — do not commit, publish, or redistribute them.**
- **Chromium** is BSD-licensed and technically redistributable, and may work for basic browsing, but is **not supported** for Belljar's strict 55-signal Google Chrome oracle parity guarantee (for example, Chromium lacks the `"Google Chrome"` Client Hints brand).

## Ubuntu Base Userspace (Not Vendored)

- `packages/sandbox/rootfs/build-rootfs.sh` constructs the Ubuntu 24.04 (`noble`) rootfs locally from the user's configured Ubuntu mirror (`debootstrap` or `docker`). No Ubuntu base packages or binaries are vendored in this repository.

## Desktop Font Corpus (Pulled from Ubuntu Mirrors at Build Time)

`packages/sandbox/rootfs/build-rootfs.sh` installs only free/open-licensed font packages from Ubuntu mirrors (never vendored in git):

| Ubuntu Package                              | License                                      |
| ------------------------------------------- | -------------------------------------------- |
| `fonts-liberation`                          | SIL Open Font License (OFL-1.1)              |
| `fonts-dejavu-core`, `fonts-dejavu-extra`   | Bitstream Vera / DejaVu License (permissive) |
| `fonts-noto-core`, `fonts-noto-color-emoji` | SIL Open Font License (OFL-1.1)              |
| `fonts-ubuntu`                              | Ubuntu Font Licence (UFL-1.0)                |
| `fonts-freefont-ttf`                        | GNU GPLv3+ with Font Exception               |

> **Policy:** Never add `ttf-mscorefonts-installer` (Microsoft Core Fonts) to the rootfs builder or image recipes. Its EULA prohibits redistribution of packaged images.

## Firecracker & Linux Kernel (Optional Sandbox)

- [Firecracker](https://github.com/firecracker-microvm/firecracker) is Apache-2.0 and brought by the host operator.
- The guest Linux kernel (`vmlinux`) is GPL-2.0 and brought by the host operator.
