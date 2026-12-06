#!/usr/bin/env node
// Runs the TypeScript source directly until there is a build step.
import { register } from "tsx/esm/api";
register();
await import("../src/main.ts");
