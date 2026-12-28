#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseArgs } from "node:util";
import { createLloomServer, createLocalToolRegistry } from "./dist/index.js";

const { values } = parseArgs({ options: { profile: { type: "string" } } });
const server = createLloomServer(createLocalToolRegistry(values.profile));
await server.connect(new StdioServerTransport());
