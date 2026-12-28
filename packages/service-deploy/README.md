# @open-tomato/service-deploy

[![npm](https://img.shields.io/npm/v/@open-tomato/service-deploy?label=npm&color=cb3837)](https://www.npmjs.com/package/@open-tomato/service-deploy)
[![CI](https://github.com/open-tomato/service/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/open-tomato/service/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/open-tomato/service/blob/main/LICENSE)

Deploy tooling for apps built on the
[@open-tomato/service](https://github.com/open-tomato/service) stack. It runs
outside the app's image and has no dependencies.

> **Status: in development.** The package exports the steps `check`,
> `buildBase`, `build` and `publish`, and `deploy`, which runs all four. The
> `service-deploy` command runs one step or a whole deploy, and
> `service-deploy --help` lists its commands. No step starts a container.

## Records

Each step answers with a `StepRecord`, and a deploy with a `DeployRecord`
that lists them. `deployId` names a deploy by its app and its start in UTC:

```ts
import { deployId } from '@open-tomato/service-deploy';

deployId('orders', new Date('2026-11-16T14:35:52Z'));
// 'orders-20261116-143552'
```

## Requirements

Node.js 22 or later, or Bun. ESM only.

## Links

- [The stack's README](https://github.com/open-tomato/service#readme)
- [Issues](https://github.com/open-tomato/service/issues)

Licensed under Apache-2.0.
