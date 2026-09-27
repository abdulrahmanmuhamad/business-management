import { readFileSync } from "node:fs";
const value = JSON.parse(readFileSync(process.argv[2], "utf8"))["containerimage.digest"];
if (!/^sha256:[0-9a-f]{64}$/u.test(value ?? "")) throw new Error("Build did not produce an image manifest digest.");
process.stdout.write(value);
