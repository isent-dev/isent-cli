#!/usr/bin/env node
import { nodeContext } from "./context";
import { run } from "./run";

// The process ends on its own once the command is done and stdout and stderr have flushed: process.exit here would
// drop output a slow reader has not taken yet. Nothing is left holding the event loop (see nodeContext).
run(process.argv.slice(2), nodeContext()).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`isent: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
