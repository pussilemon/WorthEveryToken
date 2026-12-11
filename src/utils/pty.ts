/**
 * node-pty is an optional native dependency: only agy builds older than 1.5.25, which hang without a
 * terminal (`agy.use_pty: true`), need it. It is loaded on first use so that wet installs and runs
 * for every other setup even where the module could not be compiled.
 */
type NodePty = typeof import("node-pty");

export async function loadNodePty(): Promise<NodePty> {
  try {
    const mod = (await import("node-pty")) as NodePty & { default?: NodePty };
    return mod.default ?? mod;
  } catch (err: any) {
    throw new Error(
      `node-pty, needed by agy.use_pty, could not be loaded (${err?.message ?? String(err)}). ` +
        "Install a C/C++ toolchain (Debian/Ubuntu: build-essential) and reinstall wet's dependencies, " +
        "or update agy to 1.5.25 or newer and set agy.use_pty to false."
    );
  }
}
