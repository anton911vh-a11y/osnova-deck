import { osnovaDeckHome } from "./config.ts";
import { loadOrCreateHostIdentity, type HostIdentity } from "./roomCrypto.ts";
import { computeWorkspaceFingerprint } from "./workspaceFingerprint.ts";
import { buildBindingsSync, listBindings, nextRevision, removeBinding, setBinding } from "./bindings.ts";

/** CLI: `osnova-deck-host bindings set <roomId> <path> [--readonly] [--no-tests] | remove <roomId> | list`. */

export interface BindingsCliOptions {
  home?: string;
  hostId?: string;
  identity?: HostIdentity;
}

export async function runBindingsCli(argv: string[], opts: BindingsCliOptions = {}): Promise<string> {
  const args = argv[0] === "bindings" ? argv.slice(1) : argv.slice();
  const home = opts.home ?? osnovaDeckHome();
  const identity = opts.identity ?? (await loadOrCreateHostIdentity(home));
  const hostId = opts.hostId ?? identity.keyId;
  const sub = args[0];
  if (sub === "list") {
    const bindings = await listBindings(home);
    return JSON.stringify({ ok: true, bindings }, null, 2);
  }
  if (sub === "set") {
    const roomId = args[1];
    const path = args[2];
    if (!roomId || !path) throw new Error("usage: bindings set <roomId> <path> [--readonly] [--no-tests]");
    const readonly = args.includes("--readonly");
    const noTests = args.includes("--no-tests");
    const access = readonly ? "readonly" : "readwrite";
    const canRunTests = !noTests;
    const fp = computeWorkspaceFingerprint(path);
    await setBinding(home, { roomId, path, access, canRunTests });
    const revision = await nextRevision(home, hostId, roomId);
    const sync = buildBindingsSync(identity, {
      hostId, roomId, access, canRunTests,
      gitCommit: fp.baseCommit, dirtyDigest: fp.dirtyDigest, bindingFingerprint: fp.bindingFingerprint,
      revision,
    });
    return JSON.stringify({ ok: true, roomId, access, canRunTests, revision, bindingFingerprint: fp.bindingFingerprint, sync }, null, 2);
  }
  if (sub === "remove") {
    const roomId = args[1];
    if (!roomId) throw new Error("usage: bindings remove <roomId>");
    await removeBinding(home, roomId);
    const revision = await nextRevision(home, hostId, roomId);
    const sync = buildBindingsSync(identity, {
      hostId, roomId, access: "none", canRunTests: false,
      gitCommit: "none", dirtyDigest: "none", bindingFingerprint: "none",
      revision, removed: true,
    });
    return JSON.stringify({ ok: true, roomId, removed: true, revision, sync }, null, 2);
  }
  throw new Error("unknown bindings subcommand: " + sub);
}
