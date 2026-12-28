import { extensionLinkClicksAvailable, extensionLinkScheme, formatExtensionLink } from "@oh-my-pi/pi-tui/render/extension-links";
import { toolRenderers, type ToolRenderer } from "@oh-my-pi/pi-tui/tools";
import type { Decorate } from "./tool-links.ts";

export { formatExtensionLink, toolRenderers as registry };

export function attach(name: string, decorate: Decorate) {
  const renderer = toolRenderers[name]!;
  const original = renderer.renderResult;
  const wrapped: ToolRenderer["renderResult"] = function (this: ToolRenderer, result, options, theme, args) {
    const component = original.call(this, result, options, theme, args);
    if (!component) return;
    const render = component.render;
    component.render = function (width) {
      const rows = render.call(this, width);
      if (!extensionLinkClicksAvailable() || !extensionLinkScheme("octo:")) return rows;
      return decorate(rows, result, args);
    };
    return component;
  };
  renderer.renderResult = wrapped;
  return () => {
    if (renderer.renderResult === wrapped) renderer.renderResult = original;
  };
}
