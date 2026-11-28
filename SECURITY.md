# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report privately through GitHub: **Security → Report a vulnerability** on this repository (private vulnerability reporting), or email **hello@zeeka.nz** with "ZeeChat security" in the subject.

Include what you found, the version (Settings → About), and steps to reproduce. You'll get an acknowledgement, and a fix or a decision on the report as soon as it can be investigated.

## Supported versions

Only the latest release receives security fixes.

## Scope notes

ZeeChat keeps its data local: chats in a SQLite file in `%APPDATA%\com.zeechat.app`, API keys and MCP secrets in Windows Credential Manager, generated files in `Documents\ZeeChat Workspace`. Reports about how any of that could leak, or about the tool-calling, file-access, MCP, web-fetch (SSRF) and terminal-agent permission boundaries, are especially welcome.

## Never commit secrets

If you contribute, never include API keys, tokens, certificates (`.pfx`/`.pem`) or passwords. Release signing uses a certificate held in the maintainer's Windows certificate store and is never stored in the repository.
