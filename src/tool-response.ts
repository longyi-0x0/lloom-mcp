import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Resvg } from "@resvg/resvg-js";
import type { ToolObject } from "@lonyi/lloom-tools";

export function toolResponse(input: ToolObject, result: ToolObject): CallToolResult {
  if (input.format === "png" && typeof result.markup === "string" &&
      typeof result.width === "number" && typeof result.height === "number") {
    const { markup, ...metadata } = result;
    const { width, height } = result;
    const mode = width >= height ? "width" : "height";
    const rendered = new Resvg(markup, {
      fitTo: { mode, value: Math.max(1, Math.min(1600, Math.ceil(Math.max(width, height)))) },
    }).render();
    return {
      content: [
        { type: "text", text: JSON.stringify(metadata) },
        { type: "image", mimeType: "image/png", data: rendered.asPng().toString("base64") },
      ],
      structuredContent: metadata,
    };
  }
  return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
}
