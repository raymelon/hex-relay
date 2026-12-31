# Dummy TLS fixture for automated tests

This directory contains a throwaway self-signed certificate and private key for
`tray-rs` integration tests only.

- **Dummy / test-only:** it is not a real host certificate, not a user's TLS
  identity, and is never copied into the installed runtime.
- It is generated for `CN=localhost` with SANs `DNS:localhost` and
  `IP:127.0.0.1`; it cannot impersonate a LAN host.
- It exists only so `tests/relay_child.rs` can start a local HTTPS test server.
- It is intentionally committed as test fixture data and is safe to keep in
  source control. Do not use it outside tests.

Production certificates are generated locally by `scripts/install.ps1` and
stored only under the untracked `.runtime/` directory.
