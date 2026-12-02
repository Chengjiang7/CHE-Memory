#!/usr/bin/env node
import { main } from '../src/cli.mjs';

// Test-only fault injection (temporary data dirs only): CHE_MEMORY_FAULT_AT=<point> SIGKILLs at that point.
const faultPoint = process.env.CHE_MEMORY_FAULT_AT;
const faultAt = faultPoint ? async point => { if (point === faultPoint) { process.stderr.write(`KILL_POINT=${point}\n`); process.kill(process.pid, 'SIGKILL'); } } : undefined;
const { exitCode, output } = await main(process.argv.slice(2), { faultAt });
process.stdout.write(JSON.stringify(output, null, 2) + '\n');
process.exitCode = exitCode;
