/*
 * Which esbuild inputs are neither the plugin nor Vencord's JSX inject (they must not end up in the add-on).
 * esbuild reports real paths: with .vencord as a link (git worktree), the inject shows up outside the repository.
 */
import { realpathSync } from "fs";
import { join, relative } from "path";

const posix = p => p.replaceAll("\\", "/");

export function foreignInputs(repo, pluginDir, inject, inputs) {
    const allowed = [inject, posix(relative(realpathSync(repo), realpathSync(join(repo, inject)))), "telinha-addon-entry.ts"];
    return [...new Set(inputs.map(posix))]
        .filter(i => !i.startsWith("node_modules/") && !i.includes(":") && !i.startsWith(pluginDir + "/") && !allowed.includes(i));
}
