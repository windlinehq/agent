import { expect, test } from "bun:test";
import { copyFile, cp, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCore } from "@windline/core";
import { discardTemporaryDirectory } from "./cleanup";

test("loads windline-agent and registers agent@1", async () => {
  const home = await mkdtemp(join(tmpdir(), "windline-agent-"));
  try {
    const pluginDir = join(home, "plugins", "windline-agent");
    await mkdir(pluginDir, { recursive: true });
    await copyFile(new URL("../windline.json", import.meta.url), join(pluginDir, "windline.json"));
    await cp(new URL("../src/", import.meta.url), join(pluginDir, "src"), { recursive: true });

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["windline-agent"]);
      expect(core.providers("agent@1")).toEqual(["windline-agent"]);
    } finally {
      await core.stop();
    }
  } finally {
    discardTemporaryDirectory(home);
  }
});
