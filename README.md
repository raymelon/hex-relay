<p align="center"><img src="assets/vortex-app-icon.png" alt="Hex Relay app icon" width="160"></p>

# Hex Relay

Hex Relay lets another Windows PC use **Hex** dictation on your host PC over your local network. The host keeps Hex local; the client gets a per-device API key and sends audio through an HTTPS relay.

**Built with Orca in mind, OpenAI-compatible underneath.** The pairing flow, certificate steps, and examples in this README target Orca's Voice settings, but the relay is not hard-wired to Orca. It exposes an OpenAI-compatible API (`/v1/models` and `/v1/audio/transcriptions`) protected by standard Bearer device keys. Any client that accepts a custom OpenAI-compatible Base URL and API key can use the relay; Orca is the primary documented client, not the only possible one.

> **About the pictures in this README:** every picture below is a **wireframe**, not a screenshot. Each one closely follows the real UI's layout, labels, and flow so you can navigate without screenshots. Colors, fonts, icons, window chrome, and some native Windows/Edge details can differ from the real screen. Every rendered wireframe also carries the disclaimer inside the image itself.

## How it works

```mermaid
flowchart LR
    subgraph Client["Client Windows PC"]
        Edge["Edge browser<br/>pairing page"]
        Orca["Native Orca<br/>Voice → Cloud → OpenAI-compatible"]
    end
    subgraph Host["Host Windows PC"]
        Tray["Hex Relay tray + GUI windows"]
        Relay["hex-relay<br/>HTTPS listener on chosen port"]
        Hex["Hex dictation service<br/>loopback only"]
    end
    Edge -->|"HTTPS /pair<br/>one-time pairing code"| Relay
    Orca -->|"HTTPS /v1<br/>Bearer device API key + audio"| Relay
    Relay -->|"local Hex API<br/>host token injected by relay"| Hex
    Tray -->|"config, TLS cert, device records, relay lifecycle"| Relay
```

- **Host installer only.** The client PC installs nothing. It uses Edge for pairing and native Orca for transcription.
- **Pairing is one-time enrollment.** The host shows a short code; the browser redeems it after the host clicks Allow. The host stores only the SHA-256 hash of the issued API key.
- **Same PC re-pairs in place.** The browser stores a random client ID in `localStorage`; the relay stores only its hash. Pairing that same browser again replaces its existing device record instead of adding a duplicate row.
- **TLS is self-signed for the LAN.** The first visit shows Edge's certificate warning. After pairing, the page hands over the current host certificate for installation into **Trusted Root Certification Authorities**. Ask an administrator before trusting a certificate you did not expect.
- **Port is configurable.** The wizard's Port field and the host **Settings** window control the HTTPS port. The client URL must use that same port.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Tray as Host tray / GUI
    participant Relay as Host hex-relay
    participant Edge as Client Edge
    participant Orca as Client native Orca
    participant Hex as Host Hex
    User->>Tray: Pair Device…
    Tray-->>User: Pairing code + https://<host>:<port>/pair
    User->>Edge: Open URL
    Edge-->>User: One-time certificate warning → Continue
    User->>Edge: Enter code + device name → Pair
    Edge->>Relay: POST /pair/enroll
    Relay-->>Tray: Pending request
    Tray-->>User: Allow / Deny
    User->>Tray: Allow
    Tray->>Relay: Decision
    Relay->>Relay: Update same client record or create new record
    Relay-->>Edge: One-time API key
    Edge-->>User: Step 1: download embedded host certificate → install as Trusted Root
    Edge-->>User: Step 2: copy API key
    User->>Orca: Voice → Speech model → Cloud → OpenAI-compatible → Base URL, Model, API Key → Save
    User->>Orca: Dictate
    Orca->>Relay: HTTPS transcription with Bearer key
    Relay->>Hex: Local transcription request
    Hex-->>Relay: Transcript
    Relay-->>Orca: Text result
```

## Requirements

- Windows host PC with Hex installed and running.
- Windows client PC on the same local network with Microsoft Edge and native Orca.
- Install/build prerequisites on the host: Node.js, OpenSSL, and the Rust toolchain with the `x86_64-pc-windows-msvc` target. PowerShell 5.1+ is built into Windows.

### Why Node.js, Rust, and PowerShell?

Each runtime has a distinct job in the current implementation:

| Runtime | Responsibility | Why it fits here |
|---|---|---|
| **Node.js** | HTTPS relay, OpenAI-compatible endpoints, streaming audio proxy, relay tests | Event-driven I/O suits many concurrent network streams. The relay has zero npm dependencies and already handles streaming, multipart, timeouts, and OpenAI-compatible routes. |
| **Rust** | Native Windows tray icon, menus, supervisor, child-process Job ownership, IPC, pinned-TLS health | A small long-lived native executable owns the tray and relay lifecycle without Electron or fragile native Node addons. |
| **PowerShell** | Setup/uninstaller/settings/pairing GUIs via WinForms, certificate generation, ACLs, autostart registry, firewall/UAC helper, shortcut, installer tests | These are Windows administration tasks using tools already present on Windows; scripts can orchestrate them directly and expose GUI windows through .NET WinForms. |

This is a pragmatic split by layer, not a claim that three languages are inherently better. A **Rust-all-in** implementation could cover the relay, tray, and installer with one toolchain; a **C#/.NET** implementation could likewise fit a Windows-only product. The current boundaries reuse a working zero-dependency relay, a native tray supervisor, and built-in Windows automation. The honest cost is that building from source requires Node.js, OpenSSL, and Rust.

## Install the host

Run `Hex-Relay-Setup.exe` from the `hex-relay` folder. The wizard detects the host LAN address, defaults the port to `7443`, and finds Hex's discovery file. **Create a desktop shortcut** is checked by default. Node.js must already be installed; a fresh install also stages the tray binary.

![Hex Relay Setup](docs/wireframes/svg/01-installer-setup.svg)

*Wireframe — resembles the real Setup window; actual colors, fonts, and controls may differ.*

![Hex Relay Setup installed](docs/wireframes/svg/01-installer-setup-success.svg)

*Wireframe — resembles the real success state; actual colors, fonts, and controls may differ. Use **Pair a device** to continue immediately.*

The installer writes a fresh config and self-signed certificate, restricts runtime file permissions, creates an owned Private firewall rule only if no usable Private rule exists, sets the current-user autostart entry, starts the tray, and optionally creates `Hex Relay.lnk` on the desktop. An existing external firewall rule is adopted and never removed by Hex Relay. Re-running setup keeps pairing data and restarts the relay.

## Pair a client PC

### 1. Start pairing on the host

Right-click the tray icon → **Pair Device…**. A GUI window opens; no terminal is used. The 10-minute code refreshes automatically and the window stays open until paired or closed.

![Pair Device dialog](docs/wireframes/svg/04-pair-device-gui-waiting.svg)

*Wireframe — resembles the real Pair Device window; exact code, colors, fonts, and native window chrome may differ.*

### 2. Open the pairing page on the client PC

Open `https://<host>:<port>/pair` in Edge. Until this host certificate is trusted, Edge shows a one-time warning. Choose **Advanced → Continue to `<host>` (unsafe)** only for your own host.

![Edge certificate warning](docs/wireframes/svg/06-edge-certificate-warning-warning.svg)

*Wireframe — resembles Edge's privacy warning; browser version, wording, and layout can differ.*

![Edge warning advanced](docs/wireframes/svg/06-edge-certificate-warning-advanced.svg)

*Wireframe — resembles Edge's expanded warning; actual links and browser chrome can differ.*

### 3. Enter the code and approve on the host

Enter the code shown on the host. The hyphen is inserted automatically after the first three characters. Leave the device name as **Windows PC** or give the PC its own name.

![Pairing page enter code](docs/wireframes/svg/07-pairing-webpage-enter.svg)

*Wireframe — resembles the real pairing page; values shown are examples.*

After submitting the code, the browser waits for the host decision:

![Pairing page waiting for approval](docs/wireframes/svg/07-pairing-webpage-approve.svg)

*Wireframe — resembles the real waiting state; the pairing code field is disabled while the request is pending.*

While the browser waits for approval, the host window changes to this state:

![Pair Device approval](docs/wireframes/svg/04-pair-device-gui-approval.svg)

*Wireframe — resembles the real approval state; actual device name and code may differ.*

On the host, click **Allow**. The browser then shows the two steps below.

### 4. Trust the host certificate FIRST, then copy the API key

The order matters. The API key is shown only once, and Orca will reject HTTPS until the client trusts the certificate.

![Pairing page paired — trust first, then key](docs/wireframes/svg/07-pairing-webpage-trust-key.svg)

*Wireframe — resembles the real paired state; the API key is always masked or omitted in documentation.*

Click **Download host certificate**. The certificate is embedded in the already-loaded page as a local data URI, so this step does not depend on a second HTTPS request. Open `hex-relay.crt` and follow the Windows wizard.

#### Important: do not accept the wizard default

Windows' default **Automatically select the certificate store** places this certificate in **Intermediate Certification Authorities**. That is not sufficient for Orca and the relay will still fail. Choose **Place all certificates in the following store → Trusted Root Certification Authorities**.

![Certificate properties](docs/wireframes/svg/08-windows-cert-wizard-open.svg)

*Wireframe — resembles Windows' Certificate dialog; dates and actual dialog styling may differ.*

![Certificate Import Wizard welcome](docs/wireframes/svg/08-windows-cert-wizard-welcome.svg)

*Wireframe — resembles Windows' Certificate Import Wizard; native Windows chrome may differ.*

![Choose Trusted Root Certification Authorities](docs/wireframes/svg/08-windows-cert-wizard-store.svg)

*Wireframe — the layout resembles Windows' wizard; the red warning is documentation emphasis. Do not leave the default automatic store selection.*

![Finish certificate import](docs/wireframes/svg/08-windows-cert-wizard-finish.svg)

*Wireframe — resembles the wizard finish page; native Windows chrome may differ.*

![Windows Security Warning](docs/wireframes/svg/08-windows-cert-wizard-security.svg)

*Wireframe — resembles Windows' Security Warning; verify the certificate is for your own host before clicking Yes.*

### 5. Configure Orca on the client PC

The labels below come from Orca's Voice settings source.

1. Open **Settings → Voice**.
2. Under **Speech model**, select **Cloud**.
3. On the **OpenAI-compatible** row, click **Set up**.
4. Enter:
   - **Base URL:** `https://<host>:<port>/v1`
   - **Model:** `parakeet_unified_en`
   - **API Key:** paste the key copied from the pairing page
5. Click **Save**.
6. Turn on **Dictation** if it is off.

![Orca Voice before provider setup](docs/wireframes/svg/09-orca-voice-settings-voice-cloud.svg)

*Wireframe — closely follows Orca's Voice settings layout and labels; theme, icons, fonts, and exact spacing may differ.*

![Orca OpenAI-compatible provider dialog](docs/wireframes/svg/10-orca-provider-dialog-provider-dialog.svg)

*Wireframe — closely follows Orca's provider dialog; Base URL, model, and key are examples/placeholders and should be replaced with your values.*

After saving, the OpenAI-compatible row is active and the provider row shows Connected:

![Orca Voice ready](docs/wireframes/svg/09-orca-voice-settings-voice-ready.svg)

*Wireframe — closely follows Orca's configured Voice state; actual theme and spacing may differ.*

![Ready to dictate](docs/wireframes/svg/10-orca-provider-dialog-ready-to-dictate.svg)

*Wireframe — illustrative readiness checklist, not a literal Orca screen.*

**Verify:** press the dictation shortcut on the client PC, speak, and finish. The transcript should appear in Orca. On the host, a successful authenticated request updates the device's **Last used** value.

## Features and daily use

### System tray menu

Right-click the tray icon for relay controls, pairing, device management, settings, logs, and exit.

- **Start Relay / Stop Relay / Restart Relay** control the host relay.
- **Icon style…** previews and saves the tray icon style.
- **Pair Device…** starts a new pairing window.
- **Paired Devices…** is dimmed until at least one device exists.
- **Settings…** opens connection settings, including the port.
- **Open Logs Folder** opens `.runtime\logs`.
- **Exit (stops relay)** stops the tray and its managed relay.
- The identity line at the top is the app title/description, not an action.

![Tray menu first run](docs/wireframes/svg/03-tray-menu-tray-first-run.svg)

*Wireframe — illustrates the Windows notification area and tray menu; actual taskbar icons, theme, system icon shapes, spacing, and menu rendering may differ.*

![Tray menu with a paired device](docs/wireframes/svg/03-tray-menu-tray-paired.svg)

*Wireframe — illustrates the paired state; actual taskbar icons, theme, and native menu rendering may differ.*

### Tray icon style picker

Choose **Icon style…** from the tray menu. Clicking a style previews it live on the tray icon. **Save** keeps the selected style; **Cancel** restores the saved style. The default is **Vortex**.

- **Vortex** — Silver Vortex swirl with a status-colored dot.
- **A - Colored glyph** — Whole Hex glyph tinted with the status color.
- **B - Original glyph + status dot** — Original Hex glyph kept; a small status dot shows the state.

![Icon style picker — Vortex saved](docs/wireframes/svg/11-icon-style-picker-saved.svg)

*Wireframe — closely follows the native picker's cards, names, and descriptions; preview artwork, colors, and spacing may differ.*

![Icon style picker — A previewed](docs/wireframes/svg/11-icon-style-picker-preview-a.svg)

*Wireframe — illustrates selecting A as a live preview before Save; actual icon artwork may differ.*

### Paired devices

Open the tray menu → **Paired Devices…**. It is a GUI window, not a terminal.

- First-time state has no device rows. The tray item is unavailable until a device pairs.
- Each row is one trusted computer, showing device name, trust status, paired time, and last used time.
- The window refreshes automatically while open.
- Pairing the same browser/PC again updates its existing row and replaces its token; it does not create another row.
- **Revoke selected device** removes that device and its key hash, then restarts the relay.
- **Pair a new device** stays available inside the window and opens a separate pairing window.
- **Close** only closes the window; it does not unpair anything.

![Paired Devices empty state](docs/wireframes/svg/05-paired-devices-empty.svg)

*Wireframe — resembles the real empty state; colors, fonts, and spacing may differ.*

![Paired Devices with one computer](docs/wireframes/svg/05-paired-devices-devices.svg)

*Wireframe — resembles the real list; example timestamps and device names may differ.*

### Custom port and Settings GUI

Open the tray menu → **Settings…**. The current port is shown with the current pairing address. Enter a free port from `1` to `65535` and click **Save**.

- The port must be available on the configured host address.
- If the new port has no Private-profile firewall allowance, Windows asks for administrator approval to add Hex Relay's own rule.
- If a suitable external Private rule already exists, Hex Relay adopts/uses it without removing it.
- Existing external rules are never removed. Only an installer-owned rule for the previous port is cleaned up.
- The relay restarts on the new port. The pairing address updates to `https://<host>:<new-port>/pair`.
- Each paired client must update its Orca **OpenAI-compatible provider → Base URL** to `https://<host>:<new-port>/v1`.

![Settings — current port](docs/wireframes/svg/12-settings-port-current.svg)

*Wireframe — resembles the host Settings window; actual current port is whatever is in config.*

![Settings — custom port saved](docs/wireframes/svg/12-settings-port-saved.svg)

*Wireframe — 9443 is an example custom port; the real window shows the configured host and port.*

### Logs

**Open Logs Folder** opens `.runtime\logs`. Logs contain runtime startup and supervision messages, not request bodies, API keys, or transcripts.

## Uninstall the host

Run `Hex-Relay-Uninstall.exe` from the `hex-relay` folder. Confirm the warning. It stops tray and relay, removes runtime config, certificate/private key, paired-device records, binaries, backups, tray settings, installer manifest, the Hex Relay autostart value, an installer-owned firewall rule if present, and the `Hex Relay.lnk` desktop shortcut if it targets this installation. It keeps `.runtime\logs` and the application/installer files.

![Uninstall confirmation](docs/wireframes/svg/02-uninstaller-confirm.svg)

*Wireframe — resembles the real uninstaller window; colors, fonts, and spacing may differ.*

![Uninstalling](docs/wireframes/svg/02-uninstaller-progress.svg)

*Wireframe — resembles the real progress state; timing and styling may differ.*

![Uninstall complete](docs/wireframes/svg/02-uninstaller-done.svg)

*Wireframe — resembles the real completion state; colors and fonts may differ.*

**Paired client PCs are not modified remotely.** Removing host pairing records makes their old API keys unusable, but certificates and saved API keys on those PCs remain until removed on each client. Remove old Hex Relay certificates from the client's CurrentUser Root store and clear/replace the old key in Orca when appropriate.

## Security notes

- Relay listens on HTTPS for a private LAN address; TLS is required for non-loopback listeners.
- Each paired device gets its own random bearer key. Only its SHA-256 hash is stored on the host.
- Revoking a device removes its hash and restarts the relay without that credential.
- Pairing files contain no raw API key: the host-code file stores only a hash of the short code, and the raw device key exists only in the enrollment response.
- Hex's own local token stays in its discovery file and is injected only by the relay when forwarding to Hex; it is never sent to clients or logged.
- The host certificate is self-signed for LAN use. Verify expected hosts and remove stale Hex Relay certificates from clients you no longer use.

## Development checks

From the `hex-relay` folder:

```powershell
npm test
cargo test --manifest-path tray-rs\Cargo.toml
powershell -ExecutionPolicy Bypass -File scripts\test-scripts.ps1
```

Wireframes are reproducible from `docs/wireframes/src/*.wiredown` with wiredown `0.3.0`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\render-wireframes.ps1
```

Rendered SVGs live in `docs/wireframes/svg/`. The render script also gives light-style wireframes an explicit white canvas and dark foreground so they stay readable when GitHub is in dark mode; dark-style wireframes already carry their own dark canvas and light foreground.
