#!/usr/bin/env node
// CommonJS launcher whose only job is the Node version guard. It must stay
// parseable by ancient Node (no ?., ??, ESM syntax): the real entry is an ESM
// graph that old Node fails to *parse*, so a guard inside it can never run.
"use strict";

// Exit 3, the runtime-error code (CLI-12): the tool could not run at all.
// Exit 1 would read as "a check failed" to a CI gate.

// The floor matches package.json `engines.node` (>=22.12, OD-8).
var parts = process.versions.node.split(".");
var major = parseInt(parts[0], 10);
var minor = parseInt(parts[1], 10);
if (!(major > 22 || (major === 22 && minor >= 12))) {
  console.error(
    "servicenow-preflight requires Node.js >= 22.12, but this is " +
      process.versions.node +
      ".\nUse a newer runtime, e.g.: nvm install 22 && nvm use 22",
  );
  process.exit(3);
}

import("../build/cli.js").catch(function (err) {
  var message = err && err.message ? err.message : String(err);
  console.error("servicenow-preflight failed to start: " + message);
  if (process.env.SNPF_DEBUG && err && err.stack) {
    console.error(err.stack);
  } else {
    console.error("Set SNPF_DEBUG=1 to see the full stack trace.");
  }
  process.exit(3);
});
