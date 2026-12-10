# Security Policy

## Supported Versions

While `alibai` is in pre-1.0 (`0.x`) development, security fixes are applied to the latest minor release line.

| Version | Supported |
| ------- | --------- |
| `0.10.x` | Yes       |
| `< 0.10` | No        |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues, pull requests, or discussions.

Instead, report vulnerabilities privately through GitHub Private Vulnerability Reporting:

- https://github.com/kut7728/alibi-for-ai/security/advisories/new

When reporting an issue, please include as much of the following as you can to help reproduce and triage the problem quickly:

- The affected `alibai` version (for example `alibai --version` or commit SHA)
- Your Node.js version and operating system
- Affected component (CLI, local viewer, HTML/PDF export, browser/mobile capture, or bundled skill)
- Step-by-step reproduction instructions or a minimal proof of concept
- Potential security impact and any suggested remediation

## Response Expectations

- **Acknowledgement:** We aim to acknowledge new private vulnerability reports within 5 business days.
- **Triage & updates:** After reproducing and confirming the issue, we will provide status updates as a fix is developed and tested.
- **Disclosure:** We coordinate public disclosure once a patched release is published to npm and GitHub Releases. Please keep details confidential until the fix is available.
