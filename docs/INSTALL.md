# Installing Essay Down

Essay Down ships as four installers. Pick the one for your system. pandoc and typst, which make the
exported files, come inside each one.

| System | File |
| --- | --- |
| macOS (Apple silicon and Intel) | `Essay-Down_<version>_universal.dmg` |
| Linux, any distribution (x86_64) | `Essay-Down_<version>_amd64.AppImage` |
| Debian, Ubuntu (x86_64) | `Essay-Down_<version>_amd64.deb` |
| Windows (64-bit) | `Essay-Down_<version>_x64_en-US.msi` |

The installers are not signed, so macOS and Windows warn you before the first start.

## Check your download

`SHA256SUMS.txt` comes with the installers. With it in the same folder as your file:

- Linux: `sha256sum -c --ignore-missing SHA256SUMS.txt`
- macOS: `shasum -a 256 -c --ignore-missing SHA256SUMS.txt`
- Windows (PowerShell): `Get-FileHash .\Essay-Down_<version>_x64_en-US.msi` and compare the result
  with that file's line.

## macOS

1. Open the `.dmg` and drag **Essay Down** to **Applications**.
2. Gatekeeper blocks an app that is not signed, sometimes saying it "is damaged". In Terminal, run:

   ```sh
   xattr -dr com.apple.quarantine "/Applications/Essay Down.app"
   ```

3. Open Essay Down.

## Windows

**Testers: uninstall an earlier test build before you install a newer one, and uninstall any test
build before you install the 0.1.0 release.** An installer's version holds only numbers, so to
Windows every 0.1.0 test build and the 0.1.0 release are the same version. Uninstall under
**Settings → Apps → Installed apps → Essay Down → Uninstall**.

1. Open the `.msi`.
2. SmartScreen shows "Windows protected your PC". Choose **More info**, then **Run anyway**.
3. Finish the installer.

## Linux: AppImage

```sh
chmod +x Essay-Down_<version>_amd64.AppImage
./Essay-Down_<version>_amd64.AppImage
```

An AppImage needs FUSE 2:

- Arch: `sudo pacman -S fuse2`
- Ubuntu 22.04, Debian 12: `sudo apt install libfuse2`
- Ubuntu 24.04 and later: `sudo apt install libfuse2t64`

## Linux: .deb

```sh
sudo apt install ./Essay-Down_<version>_amd64.deb
```

- The package puts its own pandoc and typst at `/usr/bin/pandoc` and `/usr/bin/typst`. It **cannot
  be installed while your system's `pandoc` package is installed** (`trying to overwrite
  '/usr/bin/pandoc'`). Use the AppImage instead, or remove that package first.
- **Testers:** remove a test build (`sudo apt remove essay-down`) before you install the release.
  The package manager counts `0.1.0` as older than `0.1.0-rc1`.
