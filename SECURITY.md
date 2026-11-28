# Security Policy

`node-redfish` is used to manage out-of-band server controllers, so security issues are taken seriously and responsible disclosure is appreciated.

## Supported versions

Security fixes are released for the latest minor version of the current major release.

| Version | Supported |
| ------- | --------- |
| 1.x     | Yes       |
| < 1.0   | No        |

## Reporting a vulnerability

**Do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Report them privately through GitHub's private vulnerability reporting:

**[Report a vulnerability](https://github.com/SourceRegistry/node-redfish/security/advisories/new)**

Please include as much of the following as you can:

- The type of issue (for example credential leakage, TLS validation bypass, request injection, or prototype pollution)
- The affected version or versions, and the relevant source files
- Step-by-step instructions or a proof of concept that reproduces the issue
- The impact, including how an attacker could exploit it

## What to expect

- **Acknowledgement** within 3 business days.
- **Initial assessment** within 10 business days, stating whether the report is accepted and its severity.
- **Fix and disclosure**: accepted issues are fixed in a patch release, followed by a published GitHub Security Advisory that credits the reporter unless they prefer to remain anonymous. Please do not disclose the issue publicly until the advisory is published.

## Scope

In scope:

- Vulnerabilities in the `node-redfish` source code and its published npm package
- Insecure defaults, such as credentials or tokens being exposed through errors or logs

Out of scope:

- Vulnerabilities in BMC firmware or Redfish implementations themselves; report those to the hardware vendor
- Risks that follow from explicitly opting in to `insecure: true`, which disables TLS certificate verification by design
- Vulnerabilities in dependencies that do not affect `node-redfish`; report those upstream
