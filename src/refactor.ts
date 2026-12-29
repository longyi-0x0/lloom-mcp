import { locate, referenceMap, resolveStateLayers, type Document, type EventBinding, type Region } from "@lonyi/lloom-core";
import type { ToolDefinition, ToolObject, ToolRegistry } from "@lonyi/lloom-tools";

const file = { type: "string", minLength: 1, description: "Local .lloom path. Use an absolute path when possible." };
const target = { type: "string", minLength: 1, description: "Region ID from the source file." };
const localReadOnly = { readOnlyHint: true, openWorldHint: false } as const;

export const inspectGraphDefinition: ToolDefinition = {
  name: "lloom.inspect_graph",
  description: "Build a compact semantic graph of Regions, states, event bindings, state transitions and component references.",
  annotations: localReadOnly,
  inputSchema: {
    type: "object",
    properties: {
      file,
      target,
      includeReferences: { type: "boolean", description: "Include component instance references. Defaults to true." },
    },
    required: ["file"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: { revision: { type: "string" }, graph: { type: "object", additionalProperties: true } },
    required: ["revision", "graph"],
  },
};

export const planRefactorDefinition: ToolDefinition = {
  name: "lloom.plan_refactor",
  description: "Find the states, events, instances and references affected by renaming or replacing a Region, layer or element target. This is a read-only impact plan.",
  annotations: localReadOnly,
  inputSchema: {
    type: "object",
    properties: {
      file,
      from: { ...target, description: "Existing exact target or target prefix to replace." },
      to: { ...target, description: "Proposed target or target prefix." },
    },
    required: ["file", "from", "to"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: { revision: { type: "string" }, plan: { type: "object", additionalProperties: true } },
    required: ["revision", "plan"],
  },
};

export const verifyFlowsDefinition: ToolDefinition = {
  name: "lloom.verify_flows",
  description: "Verify event targets, visible-state bindings, @setState destinations and state reachability without modifying the design.",
  annotations: localReadOnly,
  inputSchema: {
    type: "object",
    properties: { file, target },
    required: ["file"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      revision: { type: "string" },
      passed: { type: "boolean" },
      issues: { type: "array", items: { type: "object", additionalProperties: true } },
      summary: { type: "object", additionalProperties: true },
    },
    required: ["revision", "passed", "issues", "summary"],
  },
};

type GraphIssue = {
  code: string;
  severity: "error" | "warning";
  message: string;
  region: string;
  eventIndex?: number;
  target?: string;
  state?: string;
};

function setState(event: EventBinding) {
  const annotation = event.annotations?.find(item => item.name === "setState");
  return typeof annotation?.argument === "string" ? annotation.argument : undefined;
}

function eventTarget(region: Region, event: EventBinding) {
  return event.target ? `${region.id}.${event.target}` : undefined;
}

function stateName(region: Region, id: string | undefined) {
  return id ? region.states.find(state => state.id === id)?.name ?? id : undefined;
}

function inspectRegion(document: Document, region: Region, includeReferences: boolean, externallySelected = new Set<string>()) {
  const stateIds = new Set(region.states.map(state => state.id));
  const issues: GraphIssue[] = [];
  const transitions: Array<{ from: string | null; to: string; eventIndex: number; type: string; target?: string; alias?: string }> = [];
  const events = (region.events ?? []).map((event, eventIndex) => {
    const absoluteTarget = eventTarget(region, event);
    const destination = setState(event);
    const eventIssues: GraphIssue[] = [];
    if (absoluteTarget) {
      try {
        locate(document, absoluteTarget);
      } catch {
        eventIssues.push({
          code: "missing-event-target", severity: "error",
          message: `Event target does not resolve: ${event.target}`,
          region: region.id, eventIndex, target: event.target, state: event.state,
        });
      }
    }
    if (event.state && !stateIds.has(event.state)) {
      eventIssues.push({
        code: "missing-event-state", severity: "error",
        message: `Event refers to an unknown state: ${event.state}`,
        region: region.id, eventIndex, state: event.state,
      });
    }
    if (destination && !stateIds.has(destination)) {
      eventIssues.push({
        code: "missing-set-state", severity: "error",
        message: `@setState refers to an unknown state: ${destination}`,
        region: region.id, eventIndex, state: destination,
      });
    }
    if (event.state && stateIds.has(event.state) && event.target) {
      const layerId = event.target.split(".")[0];
      const layers = resolveStateLayers(region, event.state);
      if (layers && !layers.some(layer => layer.id === layerId)) {
        eventIssues.push({
          code: "hidden-event-target", severity: "warning",
          message: `Event target is not visible in state ${event.state}: ${event.target}`,
          region: region.id, eventIndex, target: event.target, state: event.state,
        });
      }
    }
    issues.push(...eventIssues);
    if (destination && stateIds.has(destination)) {
      transitions.push({
        from: event.state ?? null, to: destination, eventIndex,
        type: event.type, target: event.target, alias: event.alias,
      });
    }
    return {
      index: eventIndex,
      type: event.type,
      target: event.target ?? null,
      state: event.state ?? null,
      alias: event.alias ?? null,
      setState: destination ?? null,
      setStateName: stateName(region, destination) ?? null,
      issues: eventIssues,
    };
  });

  const initial = region.states.find(state => state.default)?.id ?? region.states[0]?.id ?? null;
  const reachable = new Set<string>();
  if (initial) {
    const queue = [initial];
    while (queue.length) {
      const current = queue.shift()!;
      if (reachable.has(current)) continue;
      reachable.add(current);
      for (const transition of transitions) {
        if (transition.from === null || transition.from === current) {
          if (!reachable.has(transition.to)) queue.push(transition.to);
        }
      }
    }
  }
  const unreachableStates = region.states
    .filter(state => initial && !reachable.has(state.id) && !externallySelected.has(state.id))
    .map(state => ({ id: state.id, name: state.name }));
  for (const state of unreachableStates) {
    issues.push({
      code: "unreachable-state", severity: "warning",
      message: `State cannot be reached from ${initial}: ${state.id}`,
      region: region.id, state: state.id,
    });
  }

  return {
    id: region.id,
    name: region.name ?? null,
    size: [region.width, region.height],
    states: region.states.map(state => ({
      id: state.id, name: state.name, default: Boolean(state.default), layers: state.layers,
    })),
    events,
    transitions,
    initialState: initial,
    reachableStates: [...reachable],
    externallySelectedStates: [...externallySelected],
    unreachableStates,
    issues,
    ...(includeReferences ? { references: referenceMap(document).references.filter(reference => reference.from === region.id) } : {}),
  };
}

export function inspectGraph(document: Document, targetRegion: string | undefined, includeReferences = true) {
  const selected = targetRegion ? locate(document, targetRegion).r : undefined;
  const mappedReferences = referenceMap(document);
  const regions = document.regions.filter(region => !selected || region === selected)
    .map(region => inspectRegion(
      document,
      region,
      includeReferences,
      new Set(mappedReferences.references.filter(reference => reference.to === region.id && reference.state).map(reference => reference.state!)),
    ));
  const references = includeReferences ? mappedReferences : undefined;
  return {
    entryRegion: document.regions[0]?.id ?? null,
    regions,
    ...(references ? { definitions: references.definitions, references: references.references } : {}),
    issues: regions.flatMap(region => region.issues),
  };
}

function matchesTarget(value: string | undefined, prefix: string) {
  return Boolean(value && (value === prefix || value.startsWith(prefix + ".")));
}

export function planRefactor(document: Document, from: string, to: string) {
  const graph = inspectGraph(document, undefined, true);
  const events = graph.regions.flatMap(region => region.events
    .map(event => {
      const relativeFrom = from.startsWith(region.id + ".") ? from.slice(region.id.length + 1) : from;
      const relativeTo = to.startsWith(region.id + ".") ? to.slice(region.id.length + 1) : to;
      return { event, relativeFrom, relativeTo };
    })
    .filter(({ event, relativeFrom }) => matchesTarget(event.target ?? undefined, relativeFrom))
    .map(({ event, relativeFrom, relativeTo, }) => ({
      region: region.id, eventIndex: event.index, state: event.state, type: event.type,
      target: event.target, replacement: event.target ? relativeTo + event.target.slice(relativeFrom.length) : null,
    })));
  const references = (graph.references ?? []).filter(reference =>
    matchesTarget(reference.target, from) || reference.to === from ||
    graph.regions.some(region => matchesTarget(reference.target, `${region.id}.${from}`) || reference.to === `${region.id}.${from}`));
  const states = graph.regions.flatMap(region => region.states
    .filter(state => state.layers.includes(from.split(".").at(-1)!))
    .map(state => ({ region: region.id, state: state.id, name: state.name })));
  return {
    from, to,
    affectedEvents: events,
    affectedReferences: references,
    affectedStates: states,
    counts: { events: events.length, references: references.length, states: states.length },
    requiresBatchMigration: events.length + references.length + states.length > 100,
  };
}

export function verifyFlows(document: Document, targetRegion: string | undefined) {
  const graph = inspectGraph(document, targetRegion, true);
  const issues = graph.issues;
  const errors = issues.filter(issue => issue.severity === "error").length;
  const warnings = issues.filter(issue => issue.severity === "warning").length;
  return {
    passed: errors === 0,
    issues,
    summary: {
      regions: graph.regions.length,
      states: graph.regions.reduce((sum, region) => sum + region.states.length, 0),
      events: graph.regions.reduce((sum, region) => sum + region.events.length, 0),
      transitions: graph.regions.reduce((sum, region) => sum + region.transitions.length, 0),
      errors,
      warnings,
    },
  };
}

type DocumentLoader = (file: string) => Promise<{ document: Document; revision: string }>;

export function registerRefactorTools(registry: Pick<ToolRegistry, "register">, loadDocument: DocumentLoader) {
  registry.register(inspectGraphDefinition, async input => {
    const loaded = await loadDocument(input.file as string);
    return { revision: loaded.revision, graph: inspectGraph(loaded.document, input.target as string | undefined, input.includeReferences !== false) } as unknown as ToolObject;
  });
  registry.register(planRefactorDefinition, async input => {
    const loaded = await loadDocument(input.file as string);
    return { revision: loaded.revision, plan: planRefactor(loaded.document, input.from as string, input.to as string) } as unknown as ToolObject;
  });
  registerVerifyFlows(registry, loadDocument);
}

export function registerVerifyFlows(registry: Pick<ToolRegistry, "register">, loadDocument: DocumentLoader) {
  registry.register(verifyFlowsDefinition, async input => {
    const loaded = await loadDocument(input.file as string);
    return { revision: loaded.revision, ...verifyFlows(loaded.document, input.target as string | undefined) } as unknown as ToolObject;
  });
}
