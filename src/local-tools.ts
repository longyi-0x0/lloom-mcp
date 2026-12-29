import { executePackage, executePreview, type PackageRequest, type PreviewRequest } from "@lonyi/lloom-preview-runner";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  icons, inspect, locate, outline, part, proposePatch, query, read, readDocument, resolveStateId, revision,
  type Document, type PatchInput, type Rectangle,
} from "@lonyi/lloom-core";
import { renderPlan, type RenderOptions } from "@lonyi/lloom-renderer-svg";
import { ToolRegistry, toolDefinitions, type ToolDefinition, type ToolObject } from "@lonyi/lloom-tools";
import { projectDocumentOptions } from "@lonyi/lloom-project/node";
import { exportDesign, galleryPage } from "./gallery.js";
import { analyzeLayout, layoutOperations } from "./layout.js";
import { guide } from "./guide.js";
import { registerRefactorTools } from "./refactor.js";
import { diagnostics, fileOnly, registerCheckAndRender } from "./verification.js";

const maxBytes = 8 * 1024 * 1024;
const isDocumentFile = (file: string) => file.toLowerCase().endsWith(".lloom");
function readFile(file: string) {
  const info = statSync(file);
  if (!info.isFile() || info.size > maxBytes) throw new Error("Expected a regular design file up to 8 MiB.");
  const data = readFileSync(file);
  if (data.length > maxBytes) throw new Error("Design file exceeds 8 MiB.");
  return data.toString("utf8");
}

function designPath(input: string) {
  if (!isDocumentFile(input)) throw new Error("Expected a .lloom path.");
  const file = realpathSync(input);
  if (!isDocumentFile(file)) throw new Error("Expected a .lloom file.");
  return file;
}

async function load(file: string, source = readFile(file)) {
  const context = projectDocumentOptions(file, readFile);
  const { options } = context;
  const document = readDocument(source, undefined, options);
  const rootRevision = await revision(source);
  return { file, source, options, document, rootRevision, revision: context.revision(rootRevision) };
}

function registerPackagePreviewTools(registry: Pick<ToolRegistry, "register">) {
  const selection = {
    package: { type: "string", minLength: 1, description: "Implementation project directory. Defaults to the server's working directory." },
    root: { type: "string", minLength: 1, description: "Design root for the selected Preview." },
    address: { type: "string", minLength: 1, description: "Design reference, for example ./controls.lloom#Button." },
    candidate: { type: "string" },
    state: { type: "string" },
    conditions: { type: "object", additionalProperties: { type: "string" } },
    props: { type: "object", additionalProperties: true },
    width: { type: "number", exclusiveMinimum: 0 },
    height: { type: "number", exclusiveMinimum: 0 },
    timeout: { type: "integer", minimum: 1, maximum: 60000 },
    trustImplementation: { type: "boolean", description: "Set to true after the user authorizes execution of this implementation's Runner." },
  };
  const capture = {
    instance: { type: "string" },
    selector: { type: "string" },
    output: { type: "string", minLength: 1 },
  };
  const tolerance = {
    channelTolerance: { type: "integer", minimum: 0, maximum: 255 },
    maxDiffRatio: { type: "number", minimum: 0, maximum: 1 },
    toleranceReason: { type: "string" },
  };
  const actions = {
    list: {
      description: "List an implementation project's design references, Preview coverage and missing mappings.",
      properties: { missing: { type: "boolean" }, group: { type: "string" } },
    },
    inspect: { description: "Inspect one design, its inputs and its Preview mappings.", properties: {} },
    render: { description: "Capture one implementation Preview and return its PNG.", properties: capture },
    compare: { description: "Compare design and implementation across states and return a PNG comparison.", properties: { ...capture, ...tolerance } },
    check: { description: "Verify Preview coverage, pixels and behaviors. Read passed to determine the outcome.", properties: { ...capture, ...tolerance } },
  };
  for (const action of Object.keys(actions) as (keyof typeof actions)[]) {
    const { description, properties } = actions[action];
    registry.register({
      name: "lloom.preview." + action,
      description: description + " This tool can execute the selected Runner and requires trustImplementation: true.",
      inputSchema: {
        type: "object",
        required: ["inspect", "render", "compare"].includes(action) ? ["address"] : [],
        additionalProperties: false,
        properties: { ...selection, ...properties },
      },
      outputSchema: { type: "object", properties: {}, additionalProperties: true },
    }, async input => {
      const { trustImplementation, ...request } = input;
      if (trustImplementation !== true) throw new Error("Runner execution requires trustImplementation for the selected implementation.");
      return await executePackage({ ...request, action } as PackageRequest) as ToolObject;
    });
  }
}

const profiles = {
  core: [],
  extended: ["lloom.analyze", "lloom.inspect_graph", "lloom.icons", "lloom.export"],
  preview: ["lloom.preview", "lloom.preview.list", "lloom.preview.inspect", "lloom.preview.render", "lloom.preview.compare", "lloom.preview.check"],
  gallery: ["lloom.gallery", "lloom.export"],
  full: [],
};

export type ToolProfile = keyof typeof profiles;

export function createLocalToolRegistry(profile: ToolProfile = "core") {
  if (!Object.hasOwn(profiles, profile)) throw new Error("Unknown lloom profile. Choose " + Object.keys(profiles).join(", ") + ".");
  const registry = new ToolRegistry();
  const enabled = new Set(["lloom.check", "lloom.render", "lloom.verify_flows", ...profiles[profile]]);
  const register: ToolRegistry["register"] = (definition, handler) => {
    if (profile === "full") registry.register(definition, handler);
    else if (enabled.has(definition.name)) registry.register(fileOnly(definition), handler);
  };
  const proposals = new Map<string, { file: string; baseRevision: string; source: string }>();
  const saving = new Set<string>();

  registerRefactorTools({ register }, async file => {
    const loaded = await load(designPath(file));
    return { document: loaded.document, revision: loaded.revision };
  });

  function getProposal(id: string) {
    const proposal = proposals.get(id);
    if (!proposal) throw new Error("Unknown or expired proposal. Generate a new proposal.");
    return proposal;
  }

  async function assertCurrent(proposal: ReturnType<typeof getProposal>) {
    if (designPath(proposal.file) !== proposal.file || (await load(proposal.file)).revision !== proposal.baseRevision)
      throw new Error("The file or an import changed. Read the latest revision and generate a new proposal.");
  }

  async function preview(input: ToolObject) {
    const file = input.file as string | undefined;
    const id = input.proposalId as string | undefined;
    if (file !== undefined && id === undefined) return load(designPath(file));
    if (id === undefined || file !== undefined) throw new Error("Provide exactly one of file or proposalId.");
    const proposal = getProposal(id);
    await assertCurrent(proposal);
    return load(proposal.file, proposal.source);
  }

  register({
    name: "lloom.preview",
    description: "Export design inputs, inspect mappings, check evidence from an independent implementation or run Web Previews. Set trustImplementation only after authorization to run the selected implementation code.",
    inputSchema: {
      type: "object",
      required: ["action", "root"],
      additionalProperties: false,
      properties: {
        action: { enum: ["export", "list", "inspect", "run", "compare", "check"] },
        evidence: { type: "string", minLength: 1, description: "JSON evidence file from an implementation repository. No implementation code is loaded." },
        root: { type: "string", description: "Absolute path to the selected design root." },
        address: { type: "string", description: "Design reference, for example ./controls.lloom#Button." },
        targets: {
          type: "array", items: {
            type: "object", required: ["name", "roots"], additionalProperties: false,
            properties: { name: { type: "string" }, roots: { type: "array", items: { type: "string" }, minItems: 1 } },
          },
        },
        candidate: { type: "string" },
        state: { type: "string" },
        instance: { type: "string" },
        selector: { type: "string" },
        conditions: { type: "object", additionalProperties: { type: "string" } },
        width: { type: "number", exclusiveMinimum: 0 },
        height: { type: "number", exclusiveMinimum: 0 },
        timeout: { type: "integer", minimum: 1, maximum: 60000 },
        output: { type: "string" },
        channelTolerance: { type: "integer", minimum: 0, maximum: 255 },
        maxDiffRatio: { type: "number", minimum: 0, maximum: 1 },
        toleranceReason: { type: "string" },
        trustImplementation: { type: "boolean" },
      },
    },
    outputSchema: { type: "object", properties: {}, additionalProperties: true },
  }, async input => {
    const { trustImplementation, ...request } = input;
    const action = request.action;
    if (action !== "export" && action !== "list" && action !== "inspect" && !request.evidence && trustImplementation !== true)
      throw new Error("Browser execution requires trustImplementation for the selected targets.");
    return await executePreview(request as unknown as PreviewRequest) as ToolObject;
  });
  registerPackagePreviewTools({ register });
  register(toolDefinitions.guide, guide);
  register(toolDefinitions.outline, async input => {
    const { document, revision } = await load(designPath(input.file as string));
    return { revision, rows: outline(document, { target: input.target as string, depth: input.depth as number }).map(row => ({ ...row })) };
  });
  register({
    ...toolDefinitions.inspect,
    description: "Inspect properties, states and events. With sourceOffset return only a source chunk and target. Prefer direct file reads for local source.",
  }, async (input): Promise<ToolObject> => {
    const { document, revision } = await load(designPath(input.file as string));
    const target = input.target as string;
    if (input.sourceOffset !== undefined) {
      const { source, nextOffset } = read(document, { target, offset: input.sourceOffset as number });
      return { revision, object: { target }, source, nextOffset };
    }
    const { states, ...properties } = inspect(document, target);
    const object = { ...properties, ...(states && { states: states.map(state => typeof state === "string" ? state : { ...state }) }) };
    return { revision, object };
  });
  register(toolDefinitions.query, async input => {
    const { document, revision } = await load(designPath(input.file as string));
    const { target, type, name, area, state } = input as {
      target?: string; type?: string; name?: string; area?: Rectangle; state?: string;
    };
    if (state && target && !locate(document, target).r.states.some(item => item.id === state))
      throw new Error("The target Region does not define state " + state);
    return { revision, rows: query(document, { target, type, name, area, state }).map(row => ({ ...row })) };
  });
  registerCheckAndRender({ register }, preview);
  register(toolDefinitions.renderSource, (input): ToolObject => {
    const source = input.source as string;
    if (Buffer.byteLength(source, "utf8") > maxBytes) throw new Error("Source exceeds 8 MiB.");
    const document = readDocument(source, undefined, {
      resolveImport(specifier) {
        throw new Error(`Source preview cannot resolve ${specifier}. Use self-contained source or render a workspace file.`);
      },
    });
    const options = input as RenderOptions;
    const { r, l } = locate(document, options.target ?? part(document.id));
    if (l) throw new Error("Source preview requires a Region target.");
    const target = part(r.id);
    const state = resolveStateId(r, options.state);
    const { markup, width, height } = renderPlan(document, {
      target, state, viewport: options.viewport, width: options.width, height: options.height,
    });
    return { markup, width, height, target, state: state ?? null, diagnostics: diagnostics(document, target, options) };
  });
  register(toolDefinitions.gallery, async input => {
    const { document, source } = await preview(input);
    return galleryPage(document, source, input);
  });
  register(toolDefinitions.export, async input => {
    const { document, source } = await preview(input);
    return exportDesign(document, source, input);
  });
  register(toolDefinitions.analyze, async input => {
    const { document } = await preview(input);
    return analyzeLayout(document, input);
  });
  register(toolDefinitions.icons, input => ({
    names: Object.keys(icons).filter(name => name.includes(String(input.query ?? "").toLowerCase().trim())),
  }));
  register(toolDefinitions.propose, async input => {
    const current = await load(designPath(input.file as string));
    if (input.baseRevision !== current.revision)
      throw new Error("The revision changed. Read the latest revision and generate a new proposal.");
    const { after, summary } = await proposePatch({
      source: current.source,
      baseRevision: current.rootRevision,
      operations: input.operations as PatchInput["operations"],
    }, undefined, current.options);
    if (Buffer.byteLength(after) > maxBytes) throw new Error("Proposed source exceeds 8 MiB.");
    const proposalId = randomUUID();
    proposals.set(proposalId, { file: current.file, baseRevision: current.revision, source: after });
    if (proposals.size > 8) {
      const oldest = proposals.keys().next();
      if (!oldest.done) proposals.delete(oldest.value);
    }
    return { proposalId, baseRevision: current.revision, summary, ...(input.includeSource ? { after } : {}) };
  });
  register(toolDefinitions.layout, async input => {
    const current = await load(designPath(input.file as string));
    if (current.revision !== input.baseRevision) throw new Error("The revision changed. Read the latest revision and generate a new proposal.");
    const operations = layoutOperations(current.document, input);
    if (!operations.length) throw new Error("The requested layout operation produces no changes.");
    return registry.invoke(toolDefinitions.propose.name, {
      file: current.file, baseRevision: current.revision, operations, includeSource: input.includeSource,
    });
  });
  register(toolDefinitions.apply, async input => {
    const id = input.proposalId as string;
    const proposal = getProposal(id);
    const { file, source } = proposal;
    if (saving.has(file)) throw new Error("This file is already being saved.");
    saving.add(file);
    let temporary: string | undefined;
    try {
      await assertCurrent(proposal);
      const updated = await load(file, source);
      temporary = await mkdtemp(join(dirname(file), ".lloom-"));
      const nextFile = join(temporary, "updated.lloom");
      await writeFile(nextFile, source, { flag: "wx", mode: statSync(file).mode & 0o777 });
      await assertCurrent(proposal);
      await rename(nextFile, file);
      proposals.delete(id);
      return { file, revision: updated.revision };
    } finally {
      saving.delete(file);
      if (temporary) await rm(temporary, { recursive: true, force: true });
    }
  });
  return registry;
}
