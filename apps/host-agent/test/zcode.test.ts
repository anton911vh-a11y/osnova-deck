import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ZCodeChats } from "../src/chats/zcodeChats.ts";
import { discoverZcode, findZcodeRuntimeBuiltin, zcodeEnv } from "../src/zcodeAgent.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "osnova-deck-zcode-test-"));
  vi.stubEnv("PATH", "/nonexistent");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

async function writeBundle(resources: string) {
  await mkdir(join(resources, "glm"), { recursive: true });
  await mkdir(join(resources, "config", "provider"), { recursive: true });
  await writeFile(join(resources, "glm", "zcode.cjs"), "#!/usr/bin/env node\n");
  await writeFile(join(resources, "config", "provider", "zcode-builtin.json"), "{}");
}

it("spawns the bundled ZCode CLI through Node and points it at its provider config", async () => {
  const resources = join(home, "Applications", "ZCode.app", "Contents", "Resources");
  await writeBundle(resources);
  const found = await discoverZcode("darwin", { PATH: "/nonexistent" } as NodeJS.ProcessEnv, home);
  expect(found).toBeTruthy();
  const cli = join(resources, "glm", "zcode.cjs");
  expect(found!.command).toBe(process.execPath);
  expect(found!.args).toEqual([cli, "--prompt", "{prompt}"]);
  expect(found!.versionArgs).toEqual([cli, "--version"]);
  expect(found!.env?.ZCODE_RESOURCES).toBe(resources);
  expect(found!.env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(join(resources, "config", "provider", "zcode-builtin.json"));
});

it("prefers the newest runtime builtin provider config over the bundled fallback", async () => {
  const runtimeOld = join(home, ".zcode", "v2", "runtime", "provider", "darwin-aarch64", "0.0.0-dev", "endpoint-1");
  const runtimeNew = join(home, ".zcode", "v2", "runtime", "provider", "darwin-aarch64", "4.2.1", "endpoint-1");
  await mkdir(runtimeOld, { recursive: true });
  await mkdir(runtimeNew, { recursive: true });
  await writeFile(join(runtimeOld, "zcode-builtin.json"), "{}");
  await writeFile(join(runtimeNew, "zcode-builtin.json"), "{}");
  expect(findZcodeRuntimeBuiltin(home, "darwin")).toBe(join(runtimeNew, "zcode-builtin.json"));
  const env = zcodeEnv(join(home, "ZCode.app", "Contents", "Resources", "glm", "zcode.cjs"), home, "darwin", {});
  expect(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(join(runtimeNew, "zcode-builtin.json"));
});

it("returns undefined when ZCode is not installed", async () => {
  expect(await discoverZcode("linux", { PATH: "/nonexistent" } as NodeJS.ProcessEnv, home)).toBeUndefined();
});

it("passes selected --model and handles multiline prompts in ZCodeChats without control-char errors", async () => {
  const fakeCli = join(home, "fake-zcode.mjs");
  await writeFile(
    fakeCli,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(home, "argv.json"))}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: "assistant", sessionId: "zc-native-1", text: "Готово!" }));
`,
  );
  const updates: Array<Record<string, unknown>> = [];
  const chats = new ZCodeChats({
    command: process.execPath,
    args: [fakeCli, "--prompt", "{prompt}"],
    deckHome: home,
  }, (_sid, update) => updates.push(update));

  const created = await chats.new({ cwd: home, model: "GLM-5.4" });
  chats.setPermissionMode(created.sessionId, "plan");
  const res = await chats.prompt(created.sessionId, [{ type: "text", text: "Первая строка\nВторая строка" }]);
  expect(res.stopReason).toBe("end_turn");

  const { readFile } = await import("node:fs/promises");
  const argv = JSON.parse(await readFile(join(home, "argv.json"), "utf8")) as string[];
  expect(argv).toContain("--model");
  expect(argv[argv.indexOf("--model") + 1]).toBe("GLM-5.4");
  const promptArg = argv[argv.indexOf("--prompt") + 1];
  expect(promptArg).toContain("Первая строка\nВторая строка");
  expect(updates.some(u => u.sessionUpdate === "agent_message_chunk")).toBe(true);
});

it("closes child stdin, blocks concurrent prompts on one session, and re-validates workspace cwd on open/prompt", async () => {
  const fakeCli = join(home, "stdin-zcode.mjs");
  await writeFile(
    fakeCli,
    `let stdinData = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdinData += chunk;
await new Promise(resolve => setTimeout(resolve, 40));
console.log(JSON.stringify({ type: "assistant", sessionId: "zc-stdin-1", text: "EOF ok:" + stdinData.length }));
`,
  );
  let allowWorkspace = true;
  const chats = new ZCodeChats({
    command: process.execPath,
    args: [fakeCli],
    deckHome: home,
    validateCwd: async () => {
      if (!allowWorkspace) throw new Error("Workspace is outside the allowed directories");
    },
  }, () => {});

  const created = await chats.new({ cwd: home });
  const firstTurn = chats.prompt(created.sessionId, [{ type: "text", text: "check stdin eof" }]);
  await expect(chats.prompt(created.sessionId, [{ type: "text", text: "overlap" }])).rejects.toThrow(/уже отвечает/);
  expect((await firstTurn).stopReason).toBe("end_turn");

  allowWorkspace = false;
  await expect(chats.open(created.sessionId)).rejects.toThrow(/outside the allowed/);
  await expect(chats.prompt(created.sessionId, [{ type: "text", text: "after revoke" }])).rejects.toThrow(/outside the allowed/);
});
