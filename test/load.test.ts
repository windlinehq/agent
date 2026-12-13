import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startCore } from "@windline/core";

test("loads windline-agent and registers agent@1", async () => {
  const home = await mkdtemp(join(tmpdir(), "windline-agent-"));
  try {
    const pluginDir = join(home, "plugins", "windline-agent");
    const manifestUrl = new URL("../windline.json", import.meta.url);
    const { entry }: { entry: string } = await Bun.file(manifestUrl).json();
    const installedEntry = join(pluginDir, entry);

    await mkdir(dirname(installedEntry), { recursive: true });
    await copyFile(manifestUrl, join(pluginDir, "windline.json"));
    await copyFile(new URL(entry, manifestUrl), installedEntry);

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["windline-agent"]);
      expect(core.providers("agent@1")).toEqual(["windline-agent"]);
    } finally {
      await core.stop();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
