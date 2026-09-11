// pnpm 12 ships native executables: Unix paths have no .exe suffix. Corepack
// and older wrappers can instead supply a JavaScript npm_execpath.
export function pnpmCommand(cli = process.env.npm_execpath) {
  if (!cli) throw new Error("Run this command through pnpm.");
  return /\.(?:cjs|mjs|js)$/iu.test(cli)
    ? { command: process.execPath, args: [cli] }
    : { command: cli, args: [] };
}
