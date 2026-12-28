import { address, geometryBounds, locate, part, resolveStateLayers, type Document, type Element } from "@lonyi/lloom-core";
import { compileScene, createSceneIndex, invert, transformPoint, type SceneNode } from "@lonyi/lloom-scene";
import type { ToolObject } from "@lonyi/lloom-tools";

const edges = {
  left: [0, 0], center: [0, 0.5], right: [0, 1],
  top: [1, 0], middle: [1, 0.5], bottom: [1, 1],
} as const;

export function layoutOperations(document: Document, input: ToolObject): ToolObject[] {
  const targets = input.targets as string[];
  const elements = targets.map(target => ({ target, ...locate(document, target) }));
  const [first] = elements;
  if (!first || elements.some(entry => !entry.e || entry.l !== first.l))
    throw new Error("Layout targets must be elements in the same layer.");
  const scene = compileScene(document, { layers: [first.l!] });
  const sceneIndex = createSceneIndex(scene);
  const boxes = elements.map(({ target, e }) => {
    const box = sceneIndex.getWorldBounds(target);
    const parent = sceneIndex.getParentTransform(target);
    if (!box || !parent) throw new Error("Target is not visible in a shared coordinate space: " + target);
    return { target, box, parent };
  });
  const moves = [];
  if (input.operation === "align") {
    const edge = edges[input.edge as keyof typeof edges];
    if (!edge || input.direction !== undefined || input.gap !== undefined) throw new Error("Alignment requires an edge.");
    const [axis, fraction] = edge;
    const values = boxes.map(({ target, box }) => ({ target, value: box[axis] + box[axis + 2] * fraction }));
    const min = Math.min(...boxes.map(({ box }) => box[axis]));
    const max = Math.max(...boxes.map(({ box }) => box[axis] + box[axis + 2]));
    const anchor = min + (max - min) * fraction;
    for (const entry of values) moves.push({ target: entry.target, axis, delta: anchor - entry.value });
  } else {
    if (input.direction === undefined || input.edge !== undefined) throw new Error("Distribution requires a direction.");
    const axis = input.direction === "horizontal" ? 0 : 1;
    boxes.sort((left, right) => left.box[axis] - right.box[axis]);
    const start = boxes[0].box[axis];
    const last = boxes.at(-1)!.box;
    const total = boxes.reduce((sum, { box }) => sum + box[axis + 2], 0);
    const gap = input.gap as number | undefined ?? (last[axis] + last[axis + 2] - start - total) / (boxes.length - 1);
    if (gap < 0) throw new Error("The selected elements overlap. Specify a nonnegative gap to distribute them.");
    let position = start;
    for (const { target, box } of boxes) {
      moves.push({ target, axis, delta: position - box[axis] });
      position += box[axis + 2] + gap;
    }
  }
  return moves.filter(move => Math.abs(move.delta) > 1e-9).map(({ target, axis, delta }) => {
    const parent = boxes.find(box => box.target === target)?.parent;
    const inverse = parent && invert(parent);
    if (!inverse) throw new Error("Target has a non-invertible coordinate transform: " + target);
    const origin = transformPoint(inverse, [0, 0]);
    const shifted = transformPoint(inverse, axis === 0 ? [delta, 0] : [0, delta]);
    const localDelta = shifted[axis] - origin[axis];
    if (!Number.isFinite(localDelta)) throw new Error("Target has an unsupported coordinate transform: " + target);
    return { op: "update", target, [axis === 0 ? "dx" : "dy"]: localDelta };
  });
}

function textWidth(text: string, size: number) {
  return Array.from(text).reduce((width, character) =>
    width + (/\s/u.test(character) ? 0.32 : /[^\u0000-\u024f]/u.test(character) ? 1 : 0.56) * size, 0);
}

function resolvedString(element: Element, key: string, props: Record<string, unknown>) {
  const value = element.attrs?.[key];
  return value && typeof value === "object" ? props[value.prop] : value;
}

export function analyzeLayout(document: Document, input: ToolObject): ToolObject {
  const target = (input.target as string | undefined) ?? part(document.id);
  const { r, l } = locate(document, target);
  if (l) throw new Error("Select a Region to analyze.");
  const state = input.state as string | undefined;
  const topFirst = resolveStateLayers(r, state) ?? r.layers.filter(layer => !layer.portal);
  const bottomFirst = [...topFirst].reverse();
  const layers = [...bottomFirst.filter(layer => !layer.portal), ...bottomFirst.filter(layer => layer.portal)];
  const checks = new Set((input.checks as string[] | undefined) ?? ["overlap", "spacing", "occlusion", "alignment", "text-overflow"]);
  const ignore = new Set(((input.ignore as string[][] | undefined) ?? []).map(pair => JSON.stringify([...pair].sort())));
  const minimumGap = (input.minimumGap as number | undefined) ?? 8;
  const boxes = layers.flatMap(layer => layer.elements.flatMap((element, index) => {
    const geometry = geometryBounds(element);
    if (!geometry) return [];
    const [x, y, width, height] = geometry;
    const box = [x + (layer.portal?.[0] ?? 0), y + (layer.portal?.[1] ?? 0), width, height];
    const size = Number(resolvedString(element, "size", r.props)) || 16;
    const estimatedWidth = element.type === "text" && !width
      ? textWidth(String(typeof element.content === "object" ? r.props[element.content.prop] : element.content ?? ""), size)
      : 0;
    if (estimatedWidth) {
      const align = resolvedString(element, "align", r.props);
      box[0] -= estimatedWidth * (align === "center" ? 0.5 : align === "end" ? 1 : 0);
      box[1] -= size;
      box[2] = estimatedWidth;
      box[3] = size;
    }
    return [{ target: address(r, layer, element, index), box, element, layer, size }];
  }));
  const offset = (input.offset as number | undefined) ?? 0;
  const pageSize = (input.pageSize as number | undefined) ?? 50;
  const rows: ToolObject[] = [];
  let total = 0;
  type Item = Pick<typeof boxes[number], "target" | "box">;
  const report = (type: string, items: Item[], distance?: number) => {
    if (!checks.has(type)) return;
    const index = total++;
    if (index >= offset && rows.length < pageSize)
      rows.push({ type, targets: items.map(item => item.target), boxes: items.map(item => item.box), ...(distance !== undefined && { distance }) });
  };
  if (checks.has("text-overflow")) {
    // Use the same wrapping, resolved props and clipping as the rendered state.
    const scene = compileScene({ ...r, regions: document.regions }, { state });
    const index = createSceneIndex(scene);
    function scan(nodes: SceneNode[]) {
      for (const node of nodes) {
        if (node.type === "textBox" && node.overflow) {
          const box = index.getWorldBounds(node.id);
          if (box) report("text-overflow", [{ target: node.id, box }]);
        } else if (node.type === "group") scan(node.children);
        else if (node.type === "instance") for (const layer of node.children) scan(layer.children);
      }
    }
    for (const layer of [...scene.children, ...scene.portals]) scan(layer.children);
  }
  for (const [index, first] of boxes.entries()) {
    const [x, y, width, height] = first.box;
    if (![...checks].some(check => check !== "text-overflow")) continue;
    for (let next = index + 1; next < boxes.length; next++) {
      const second = boxes[next];
      if (ignore.has(JSON.stringify([first.target, second.target].sort()))) continue;
      const [left, top, w, h] = second.box;
      if (!width || !height || !w || !h) continue;
      const horizontal = Math.max(x, left) - Math.min(x + width, left + w);
      const vertical = Math.max(y, top) - Math.min(y + height, top + h);
      if (horizontal < 0 && vertical < 0) {
        const firstContains = x <= left && y <= top && x + width >= left + w && y + height >= top + h;
        const secondContains = left <= x && top <= y && left + w >= x + width && top + h >= y + height;
        if (firstContains && !secondContains) continue;
        const fill = resolvedString(second.element, "fill", r.props);
        const opacity = resolvedString(second.element, "opacity", r.props) ?? 1;
        if (second.element.type === "rect" && fill && fill !== "none" && fill !== "transparent" && Number(opacity) === 1)
          report("occlusion", [first, second]);
        if (!secondContains || firstContains) report("overlap", [first, second]);
      } else if (horizontal <= 0 || vertical <= 0) {
        const gap = Math.max(horizontal, vertical);
        if (gap >= 0 && gap < minimumGap && (horizontal < 0 || vertical < 0)) report("spacing", [first, second], gap);
        const offset = horizontal < 0 ? Math.abs(x - left) : Math.abs(y - top);
        if (first.layer === second.layer && offset > 0 && offset <= 4 && gap <= 64)
          report("alignment", [first, second], offset);
      }
    }
  }
  return { target, ...(state && { state }), total, rows,
    nextOffset: offset + pageSize < total ? offset + pageSize : null };
}
