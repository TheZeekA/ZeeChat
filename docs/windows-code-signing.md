# Windows code signing

Signed Windows releases (NSIS `.exe` and `.msi`) are built with one command, run from the repository root:

```
npm run release:windows
```

It exits nonzero and prints `ERROR` / `FAIL` if anything is missing or wrong. It never falls back to an unsigned release.

## What it does

1. **Preflight** (`scripts/release/build-signed-windows.ps1`). Checks that:
   - SignTool is available. It uses `C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe` if present, otherwise the newest installed Windows SDK x64 SignTool. Override with `-SignToolPath`.
   - The certificate in `src-tauri/tauri.signed-release.conf.json` is in `Cert:\CurrentUser\My` of the account running the build.
   - That account can open its private key.
   - The certificate has the Code Signing EKU and is within its validity period.

   It then signs a throwaway file to prove signing works end to end. Run only this step with `npm run release:windows -- -PreflightOnly`.
2. **Build**. Runs `tauri build --config src-tauri/tauri.signed-release.conf.json`, using Tauri's built-in signing (`bundle.windows.certificateThumbprint`, SHA-256 file digests). For each installer, the bundler:
   - patches the bundle type into `zeechat.exe` and signs it **before** packaging it;
   - also signs `zeechat_lib.dll`, the NSIS plugins and the uninstaller;
   - signs the finished installer.

   Any signing failure fails the build. Afterwards the bundler restores the unsigned original `target\release\zeechat.exe`, so the script signs that loose copy too.

   The terminal program ships in the installers as bundle resources, which the bundler does not sign: `cli\dist\zeechat.exe` (built by `npm run build:cli`) and `target\release\zeechat-host.exe` (built by `beforeBuildCommand`) are installed as `<install dir>\cli\zeechat.exe` and `<install dir>\cli\zeechat-host.exe`. The release config's `beforeBundleCommand` runs `scripts/release/sign-cli-executables.ps1`, which signs both in place, with the same SignTool arguments, before any installer is built.
3. **Verify**. Checks only files written by this build: the loose `zeechat.exe`, `cli\dist\zeechat.exe` and `zeechat-host.exe`, each installer, and `zeechat.exe`, `cli\zeechat.exe`, `cli\zeechat-host.exe` and the install-root `zeechat-host.exe` (Tauri bundles every Cargo bin there too) extracted from each installer with 7-Zip (nothing is installed). Each file must have an intact signature, the expected thumbprint and a SHA-256 digest, and the embedded terminal executables must be identical to the loose ones. Re-check later with `npm run release:windows:verify`.

Outputs:

- `src-tauri/target/release/bundle/nsis/ZeeChat_<version>_x64-setup.exe`
- `src-tauri/target/release/bundle/msi/ZeeChat_<version>_x64_en-US.msi`

`npm run tauri dev`, plain `npm run tauri build` and non-Windows builds do not read the signing config and are unaffected. Plain `tauri build` produces unsigned installers, suitable for local testing only.

## Prerequisites

- Windows 10/11 x64, Node + `npm install`, the Rust toolchain.
- Windows SDK with *Signing Tools for Desktop Apps* (for `signtool.exe`).
- The signing certificate with its private key in `Cert:\CurrentUser\My` of **the Windows account that runs the build**. An elevated prompt under a different admin account, or a service running as SYSTEM, will not find it. No PFX file or password is needed.
- 7-Zip (optional): used to verify the executable inside the installers. Without it, that check is skipped with a warning.
- WiX and NSIS are downloaded by Tauri on first use.

## Trust: what self-signing does and does not do

The current certificate (`CN=Zeeka Limited`, thumbprint `90B5A30DD690CB9EA272644B548290D8F39ADDEF`) is **self-signed**. Signing proves that the files have not changed since Zeeka Limited's key signed them. It does **not** establish public trust:

- Windows shows "Unknown publisher", and SmartScreen still warns, as it does for unsigned downloads.
- Verification reports `trust: untrusted root (expected, self-signed)`. The script accepts that result. It does **not** accept a missing signature, a modified file (bad digest) or a different signer.
- Public trust needs a certificate from a CA in the Microsoft Trusted Root Program: an OV/EV code-signing certificate, or Azure Trusted Signing. The build scripts never add certificates to trusted stores or change Windows security settings.

## Timestamping

Releases are currently **not timestamped** (`timestampUrl` is unset). Without a timestamp, signatures stop validating when the certificate expires on **11 October 2028**. Long-term validity is not claimed.

To enable RFC 3161 timestamping, set these in `src-tauri/tauri.signed-release.conf.json`:

```json
"timestampUrl": "http://timestamp.digicert.com",
"tsp": true
```

The build then needs network access to the timestamp server, and verification will **fail** any artifact that lacks a timestamp. Confirm the timestamp in the verification output (`timestamp <date>`) before relying on it.

## Replacing or renewing the certificate

1. Install the new certificate with its private key into `Cert:\CurrentUser\My` of the build account (for example, import the PFX once via `certmgr.msc`). Do not commit PFX files, passwords or keys to the repository.
2. Put the new SHA-1 thumbprint in `bundle.windows.certificateThumbprint` in `src-tauri/tauri.signed-release.conf.json`. This is the only place it is configured; thumbprints are public.
3. Run `npm run release:windows -- -PreflightOnly`, then `npm run release:windows`.

Preflight warns 30 days before expiry and refuses to sign with an expired certificate.

## Updater signatures

ZeeChat does not currently use the Tauri updater. If it is added, Tauri creates the updater signatures (`.sig`) from the finished installers after Authenticode signing, so they match the final files. Keep `TAURI_SIGNING_PRIVATE_KEY` (and its password) in the environment for that separate mechanism. Verification fails if the updater is configured but a `.sig` is missing, or if a `.sig` is older than its installer. Do not modify installers after the build; doing so would invalidate both signatures.
