import runtime from "../package.json" with { type: "json" };

/** The plugin API version, checked against `engines.pluginApi`. 1.0.0 at M6. */
export const PLUGIN_API_VERSION = "0.1.0";

export const KERNEL_VERSION = runtime.version;
