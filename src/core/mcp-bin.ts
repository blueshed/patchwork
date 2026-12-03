#!/usr/bin/env bun
import { runMcpCli } from "./mcp-cli.ts";

const exitCode = await runMcpCli(process.argv.slice(2));
if (exitCode !== 0) process.exit(exitCode);
