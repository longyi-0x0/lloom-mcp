import { check, locate, part, type Document } from "@lonyi/lloom-core";
import { renderPlan, type RenderOptions } from "@lonyi/lloom-renderer-svg";
import { toolDefinitions, type ToolDefinition, type ToolObject, type ToolRegistry } from "@lonyi/lloom-tools";
import { registerVerifyFlows } from "./refactor.js";

export { toolResponse } from "./tool-response.js";

type DocumentLoader = (input: ToolObject) => Promise<{ document: Document; revision: string }>;

const diagnosticCodes = new Map([
  ["入口未引用", "unused-region"],
  ["超出画布", "out-of-bounds"],
  ["非等比缩放", "non-uniform-scale"],
]);

export function diagnostics(document: Document, target: string | undefined, size: Pick<RenderOptions, "width" | "height" | "state">) {
  return check(document, target, size).map(row => ({
    ...row, code: diagnosticCodes.get(row.warning) ?? "layout-warning", severity: "warning",
  }));
}

function renderComparison(document: Document, input: ToolObject) {
  const { target, viewport, width: layoutWidth, height: layoutHeight } = input as RenderOptions;
  const { r, l } = locate(document, target ?? part(document.id));
  if (l || input.state !== undefined) throw new Error("Compare states of a Region without a single-state or layer/element selection.");
  const byId = new Map(r.states.map(state => [state.id, state]));
  const ids = input.states === "all" ? [...byId.keys()] : input.states as string[];
  if (!ids.length) throw new Error("This Region has no states to compare.");
  if (new Set(ids).size !== ids.length) throw new Error("State IDs must be unique.");
  const states = ids.map(id => {
    const state = byId.get(id);
    if (!state) throw new Error("Unknown state for " + part(r.id) + ": " + id);
    return state;
  });
  const offset = (input.offset as number | undefined) ?? 0;
  const size = (input.pageSize as number | undefined) ?? 4;
  if (offset >= states.length) throw new Error("Comparison offset exceeds the selected states.");
  const baseline = states[0];
  const baselineLayers = new Set(baseline.layers);
  const panels = states.slice(offset, offset + size).map(({ id, name, layers }) => {
    const active = new Set(layers);
    const shared = layers.filter(layer => baselineLayers.has(layer));
    const originalOrder = baseline.layers.filter(layer => active.has(layer));
    return {
      id, name, layers,
      addedLayers: layers.filter(layer => !baselineLayers.has(layer)),
      removedLayers: baseline.layers.filter(layer => !active.has(layer)),
      reordered: shared.some((layer, index) => layer !== originalOrder[index]),
    };
  });
  const { markup, width, height } = renderPlan(document, {
    target, viewport, width: layoutWidth, height: layoutHeight, states: ids, statePage: { offset, size },
  });
  return {
    markup, width, height,
    comparison: {
      target: part(r.id), total: states.length, offset, baseline: baseline.id, panels,
      nextOffset: offset + size < states.length ? offset + size : null,
    },
  };
}

export function fileOnly(definition: ToolDefinition): ToolDefinition {
  if (!definition.inputSchema.properties.proposalId) return definition;
  // The SDK shares the target schema across inputs and nested outputs.
  // Clone them together to keep the full registry and custom hosts unchanged.
  const { inputSchema, outputSchema, target } = structuredClone({
    inputSchema: definition.inputSchema,
    outputSchema: definition.outputSchema,
    target: toolDefinitions.render.inputSchema.properties.target,
  });
  Object.assign(target as object, { description: "Target path from source, e.g. Panel or Panel.Main.card." });
  delete inputSchema.properties.proposalId;
  inputSchema.required = ["file", ...(inputSchema.required ?? [])];
  let description = definition.description;
  if (definition.name === "lloom.check") description = "Check layout diagnostics in a local .lloom file.";
  if (definition.name === "lloom.render")
    description = "Render a local .lloom file. Use png for visual review or svg for markup (default). Omit state for the initial view.";
  return { ...definition, description, inputSchema, outputSchema };
}

export function registerCheckAndRender(registry: Pick<ToolRegistry, "register">, loadDocument: DocumentLoader) {
  const register = registry.register.bind(registry);
  register(toolDefinitions.check, async input => {
    const { document, revision } = await loadDocument(input);
    const { target, width, height, state } = input as RenderOptions;
    return { revision, rows: diagnostics(document, target, { width, height, state }) };
  });
  register(toolDefinitions.render, async (input): Promise<ToolObject> => {
    const { document } = await loadDocument(input);
    if (input.states !== undefined) return renderComparison(document, input);
    if (input.offset !== undefined || input.pageSize !== undefined)
      throw new Error("Pagination requires states.");
    const { target, state, viewport, width: layoutWidth, height: layoutHeight } = input as RenderOptions;
    const { markup, width, height } = renderPlan(document, { target, state, viewport, width: layoutWidth, height: layoutHeight });
    return { markup, width, height };
  });
}

export function registerVerificationTools(registry: Pick<ToolRegistry, "register">, loadDocument: DocumentLoader) {
  const fileTools = {
    register: (definition: ToolDefinition, handler: Parameters<ToolRegistry["register"]>[1]) =>
      registry.register(fileOnly(definition), handler),
  };
  registerCheckAndRender(fileTools, loadDocument);
  registerVerifyFlows(fileTools, file => loadDocument({ file }));
}
