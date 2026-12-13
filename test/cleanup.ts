import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export function discardTemporaryDirectory(path: string): void {
  const command = join(homedir(), ".local", "bin", "trash");
  const result = spawnSync(command, [path], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Could not trash temporary directory: ${result.stderr || result.stdout}`);
  }
}
