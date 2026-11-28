<div align="center">

<a href="https://www.dmtf.org/standards/redfish">
  <img src="https://redfish.dmtf.org/sites/default/files/DMTF_Redfish_logo_R.jpg" alt="DMTF Redfish logo" width="320" />
</a>

# node-redfish

TypeScript client for the DMTF [Redfish](https://www.dmtf.org/standards/redfish) API

[![CI](https://img.shields.io/github/actions/workflow/status/SourceRegistry/node-redfish/ci.yml?branch=main&label=CI)](https://github.com/SourceRegistry/node-redfish/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/node-redfish)](https://www.npmjs.com/package/node-redfish)
[![npm downloads](https://img.shields.io/npm/dm/node-redfish)](https://www.npmjs.com/package/node-redfish)
[![Node.js](https://img.shields.io/node/v/node-redfish)](https://nodejs.org)
[![License](https://img.shields.io/npm/l/node-redfish)](./LICENSE)

[Documentation](https://sourceregistry.github.io/node-redfish/) |
[npm](https://www.npmjs.com/package/node-redfish) |
[Changelog](./CHANGELOG.md) |
[Issues](https://github.com/SourceRegistry/node-redfish/issues) |
[Security](./SECURITY.md)

</div>

## Overview

`node-redfish` is a client library for querying and managing baseboard management controllers (BMCs) that implement the DMTF Redfish standard, including Dell iDRAC, HPE iLO, Lenovo XClarity Controller, and Supermicro BMCs.

**Key capabilities**

- HTTP Basic, Redfish session (`X-Auth-Token`), and pre-issued token authentication
- Optional acceptance of self-signed or vendor-issued TLS certificates
- Action targets resolved from each resource's `Actions` block, as defined by the specification
- Typed helpers for Systems, Chassis, Managers, and Sessions, plus generic request methods for any other resource
- Dual ESM/CommonJS distribution with bundled type declarations

## Contents

- [Requirements](#requirements)
- [Installation](#installation)
- [Usage](#usage)
  - [Authentication](#authentication)
  - [Self-signed certificates](#self-signed-certificates)
  - [API surface](#api-surface)
  - [Errors](#errors)
- [Contributing](#contributing)
- [License](#license)

## Requirements

- Node.js 18.17 or later

## Installation

```sh
npm install node-redfish
```

## Usage

```ts
import { RedfishClient } from 'node-redfish';

const client = new RedfishClient({
  baseUrl: 'https://10.0.0.5',
  auth: { type: 'session', username: 'admin', password: 'secret' },
  // Most BMCs ship a self-signed TLS certificate.
  insecure: true,
});

await client.connect();

const root = await client.getServiceRoot();
console.log(root.RedfishVersion);

const systems = await client.getSystems();
for (const system of systems) {
  console.log(system.Id, system.PowerState, system.Status?.Health);
}

await client.resetSystem(systems[0].Id!, 'GracefulRestart');

await client.disconnect();
```

### Authentication

Three strategies are supported via the `auth` option:

```ts
// HTTP Basic auth on every request
{ type: 'basic', username: 'admin', password: 'secret' }

// Redfish session auth: connect() creates a session and captures
// X-Auth-Token; disconnect() deletes it.
{ type: 'session', username: 'admin', password: 'secret' }

// A pre-existing X-Auth-Token / bearer-style token
{ type: 'token', token: 'abc123' }
```

Omit `auth` (or pass `{ type: 'none' }`) for unauthenticated requests.

### Self-signed certificates

BMCs commonly present a self-signed or vendor-CA certificate. Pass `insecure: true` to skip TLS verification (backed by an [undici](https://github.com/nodejs/undici) `Agent`).

### API surface

```ts
client.getServiceRoot();

client.getSystems();          // expanded ComputerSystem[]
client.getSystemIds();        // string[] of resource IDs
client.getSystem(id);
client.resetSystem(id, resetType); // 'On' | 'ForceOff' | 'GracefulRestart' | ...

client.getChassisCollection();
client.getChassis(id);
client.getPower(chassisId);
client.getThermal(chassisId);

client.getManagers();
client.getManager(id);
client.resetManager(id, resetType);

client.getSessions();

// Generic escape hatches for anything not wrapped above
client.get(path);
client.post(path, body);
client.patch(path, body, etag);  // sends If-Match when etag is given
client.put(path, body, etag);
client.delete(path);
```

`resetSystem`/`resetManager` read the action `target` URL from the resource's own `Actions` block (per the Redfish spec) rather than assuming a fixed path, and throw `RedfishActionNotSupportedError` if the resource doesn't advertise that action.

### Errors

| Error | When it's thrown |
| --- | --- |
| `RedfishError` | Non-2xx response; carries `status`, `statusText`, parsed `body`, and `extendedInfo` (from `@Message.ExtendedInfo`). |
| `RedfishTimeoutError` | Request exceeded `timeoutMs` (default 15s). |
| `RedfishActionNotSupportedError` | Requested action isn't present on the resource. |

## Contributing

See [DEVELOPMENT.md](./DEVELOPMENT.md) for local setup, testing (including integration tests against a real Redfish server), and the release process.

Bug reports and feature requests are welcome through the [issue tracker](https://github.com/SourceRegistry/node-redfish/issues/new/choose). To report a security vulnerability, follow the [security policy](./SECURITY.md) instead of opening a public issue.

## License

[Apache-2.0](./LICENSE)

<sub>Redfish and the Redfish logo are trademarks of DMTF. This project is not affiliated with or endorsed by DMTF.</sub>
