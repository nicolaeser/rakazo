import type { MessagingInstallProvider, SecretStore } from "@rakazo/adapter-kit";
import { MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { fakeCleanupJobs } from "../secrets/secret-cleanup.test-support.js";
import { MessagingInstallations } from "./messaging-installations.js";

const actor: Actor = {
  spaceId: "space-a",
  userId: "user-a",
  email: "fake@example.test",
  isDeploymentOwner: false,
};
/** A chat app the deployment's one registration serves, asked by a server admin. */
const shared = {
  sharedCredential: true,
  directWorkspaces: true,
  isServerAdmin: async () => true,
};
/** `remote` is whether the secret store keeps credentials elsewhere, as a hosted one does. */
function fixture(remote = true, served?: typeof shared) {
  let session: {
    id: string;
    provider: string;
    botId: string;
    spaceId: string;
    userId: string;
    expiresAt: Date;
  } | null = null;
  let installation: Record<string, unknown> | null = null;
  const prisma = {
    bot: { findFirst: vi.fn(async () => ({ id: "bot-a", spaceId: "space-a" })) },
    spaceMember: {
      findFirst: vi.fn(async () => ({ id: "member-a", role: "owner" })),
      findUnique: vi.fn(async () => ({ role: "owner" })),
    },
    messagingInstallSession: {
      create: vi.fn(async ({ data }) => {
        session = data;
        return data;
      }),
      findUnique: vi.fn(async ({ where }) => (session?.id === where.id ? session : null)),
      deleteMany: vi.fn(async ({ where }) => {
        if (where.id && session?.id === where.id) {
          session = null;
          return { count: 1 };
        }
        return { count: 0 };
      }),
    },
    messagingInstallation: {
      findUnique: vi.fn(async () => installation),
      create: vi.fn(async ({ data }) => {
        installation = data;
        return data;
      }),
      updateMany: vi.fn(async ({ data }) => {
        Object.assign(installation!, data);
        return { count: 1 };
      }),
      findFirst: vi.fn(async ({ where }) =>
        installation?.id === where.id && installation?.userId === where.userId
          ? installation
          : null,
      ),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => {
        installation = null;
        return { count: 1 };
      }),
    },
    messagingIdentity: { deleteMany: vi.fn(async () => ({ count: 1 })) },
    $transaction: vi.fn(async (fn) => {
      const result = await fn(prisma);
      if (lostAfterCommit) throw lostAfterCommit;
      return result;
    }),
  };
  let lostAfterCommit: Error | undefined;
  const provider = {
    provider: "slack",
    authorizeUrl: (state: string) => `https://slack.com/install?state=${state}`,
    exchange: vi.fn(async () => ({
      workspaceId: "T1",
      workspaceName: "Test workspace",
      credential: "fake-token",
    })),
  } as unknown as MessagingInstallProvider;
  const secrets = {
    put: vi.fn(async () => ({ ciphertext: "sealed-token" })),
    load: vi.fn(async () => "fake-token"),
    delete: vi.fn(async () => undefined),
    isRemote: () => remote,
  } as unknown as SecretStore;
  const cleanup = fakeCleanupJobs();
  return {
    cleanup,
    /** The worker's attempt at every queued cleanup. */
    runCleanupJobs: () => cleanup.runQueued({ prisma: prisma as unknown as PrismaClient, secrets }),
    /** The next transaction commits, but the process never gets past it. */
    loseProcessAfterCommit: () => {
      lostAfterCommit = new Error("process lost after commit");
    },
    manager: new MessagingInstallations(
      prisma as unknown as PrismaClient,
      secrets,
      provider,
      cleanup.jobs,
      served,
    ),
    prisma,
    provider,
    secrets,
    setSession: (value: typeof session) => {
      session = value;
    },
    getSession: () => session,
    setInstallation: (value: typeof installation) => {
      installation = value;
    },
    getInstallation: () => installation,
  };
}
async function begin(f: ReturnType<typeof fixture>) {
  return new URL(await f.manager.start(actor, "bot-a")).searchParams.get("state")!;
}
it("binds a hashed one-use state to the tenant and stores only the sealed credential", async () => {
  const f = fixture();
  const state = await begin(f);
  expect(f.getSession()).toMatchObject({
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId: "bot-a",
  });
  expect(f.getSession()?.id).not.toBe(state);
  await f.manager.complete(actor, state, "code");
  expect(f.getInstallation()).toMatchObject({
    spaceId: "space-a",
    userId: "user-a",
    botId: "bot-a",
    workspaceId: "T1",
    ciphertext: "sealed-token",
  });
  expect(JSON.stringify(f.getInstallation())).not.toContain("fake-token");
  await expect(f.manager.complete(actor, state, "code")).rejects.toThrow("expired");
  expect(f.provider.exchange).toHaveBeenCalledTimes(1);
});
it("rejects expired and forged state before contacting Slack", async () => {
  const f = fixture();
  const state = await begin(f);
  await expect(f.manager.complete(actor, "forged", "code")).rejects.toThrow("expired");
  f.setSession({ ...f.getSession()!, expiresAt: new Date(0) });
  await expect(f.manager.complete(actor, state, "code")).rejects.toThrow("expired");
  expect(f.provider.exchange).not.toHaveBeenCalled();
});
it("does not let another Rakazo space claim an installed Slack workspace", async () => {
  const f = fixture();
  const state = await begin(f);
  f.setInstallation({
    id: "other",
    spaceId: "space-b",
    userId: "user-b",
    botId: "bot-b",
    ciphertext: "other-secret",
  });
  await expect(f.manager.complete(actor, state, "code")).rejects.toThrow("already connected");
  expect(f.secrets.put).not.toHaveBeenCalled();
  expect(f.prisma.messagingInstallation.updateMany).not.toHaveBeenCalled();
});
it("only lets the user who started the install finish it", async () => {
  const f = fixture();
  const state = await begin(f);
  await expect(f.manager.complete({ ...actor, userId: "user-b" }, state, "code")).rejects.toThrow(
    "expired",
  );
  expect(f.provider.exchange).not.toHaveBeenCalled();
  await f.manager.complete(actor, state, "code");
  expect(f.provider.exchange).toHaveBeenCalledTimes(1);
});
it("rechecks membership and bot ownership after authorization", async () => {
  const f = fixture();
  const state = await begin(f);
  f.prisma.spaceMember.findFirst.mockResolvedValueOnce(null as never);
  await expect(f.manager.complete(actor, state, "code")).rejects.toThrow("expired");
  expect(f.provider.exchange).not.toHaveBeenCalled();
});
it("requires an owned, active bot before creating an install URL", async () => {
  const f = fixture();
  f.prisma.bot.findFirst.mockResolvedValueOnce(null as never);
  await expect(f.manager.start(actor, "bot-b")).rejects.toBeInstanceOf(IsolationError);
  expect(f.prisma.messagingInstallSession.create).not.toHaveBeenCalled();
});
it("connects the user's first bot in the current space when no bot is chosen", async () => {
  const f = fixture();
  f.prisma.bot.findFirst.mockResolvedValueOnce({ id: "bot-work", spaceId: "space-work" } as never);
  await f.manager.start({ ...actor, spaceId: "space-work" });
  expect(f.prisma.bot.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { spaceId: "space-work", userId: "user-a", archivedAt: null },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
  );
  expect(f.prisma.spaceMember.findFirst).not.toHaveBeenCalled();
  expect(f.getSession()).toMatchObject({ botId: "bot-work", spaceId: "space-work" });
});
it("disconnects only the user's own installation, from any of their spaces", async () => {
  const f = fixture();
  f.setInstallation({
    id: "installation-a",
    provider: "slack",
    spaceId: "space-a",
    userId: "user-a",
    ciphertext: "sealed-token",
  });
  await f.manager.remove({ ...actor, userId: "user-b" }, "installation-a");
  expect(f.prisma.messagingInstallation.deleteMany).not.toHaveBeenCalled();
  await f.manager.remove({ ...actor, spaceId: "space-b" }, "installation-a");
  expect(f.prisma.messagingIdentity.deleteMany).toHaveBeenCalledWith({
    where: {
      spaceId: "space-a",
      provider: "slack",
      dmThreadId: { startsWith: "slack~installation-a:" },
    },
  });
  expect(f.getInstallation()).toBeNull();
  expect(f.secrets.delete).toHaveBeenCalledWith("sealed-token", stored("installation-a"));
});
it("does not load credentials after the installation owner loses membership", async () => {
  const f = fixture();
  f.setInstallation({
    id: "installation-a",
    provider: "slack",
    spaceId: "space-a",
    userId: "user-a",
    botId: "bot-a",
    ciphertext: "sealed",
  });
  f.prisma.spaceMember.findFirst.mockResolvedValueOnce(null as never);
  expect(await f.manager.getById("installation-a")).toBeNull();
  expect(f.secrets.load).not.toHaveBeenCalled();
});

it("removes an old secret reference after a successful reconnect", async () => {
  const f = fixture();
  await f.manager.complete(actor, await begin(f), "code");
  const id = f.getInstallation()!.id as string;
  vi.mocked(f.secrets.put).mockResolvedValueOnce({
    id,
    ref: "replacement",
    ciphertext: "replacement",
  });
  await f.manager.complete(actor, await begin(f), "code");
  expect(f.secrets.delete).toHaveBeenCalledWith("sealed-token", stored(id));
  expect(f.getInstallation()?.ciphertext).toBe("replacement");
});

it("removes an unreferenced secret if persisting an installation fails", async () => {
  const f = fixture();
  const state = await begin(f);
  f.prisma.messagingInstallation.create.mockRejectedValueOnce(new Error("write failed"));
  await expect(f.manager.complete(actor, state, "code")).rejects.toThrow("write failed");
  expect(f.secrets.delete).toHaveBeenCalledWith("sealed-token", stored(expect.any(String)));
  expect(f.cleanup.queued.size).toBe(0);
});

it("does not delete a credential when a write committed before a transport error", async () => {
  const f = fixture();
  const state = await begin(f);
  f.prisma.messagingInstallation.create.mockImplementationOnce(async ({ data }) => {
    f.setInstallation(data);
    throw new Error("response lost");
  });
  await expect(f.manager.complete(actor, state, "code")).rejects.toThrow("response lost");
  expect(f.secrets.delete).not.toHaveBeenCalled();
  expect(f.cleanup.queued.size).toBe(0);
});

it("disconnects installations and deletes their secret references before destroying a bot", async () => {
  const f = fixture();
  f.setInstallation({
    id: "install-a",
    provider: "slack",
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId: "bot-a",
    ciphertext: "remote-reference",
  });
  f.prisma.messagingInstallation.findMany.mockResolvedValueOnce([f.getInstallation()] as never);
  await f.manager.removeForBot({ id: "bot-a", spaceId: actor.spaceId, userId: actor.userId });
  expect(f.prisma.messagingInstallation.findMany).toHaveBeenCalledWith({
    where: { provider: "slack", botId: "bot-a", spaceId: actor.spaceId, userId: actor.userId },
  });
  expect(f.secrets.delete).toHaveBeenCalledWith("remote-reference", stored("install-a"));
});

it("keeps a completed reconnect successful when external cleanup needs a retry", async () => {
  const f = fixture();
  await f.manager.complete(actor, await begin(f), "code");
  const id = f.getInstallation()!.id as string;
  vi.mocked(f.secrets.put).mockResolvedValueOnce({ id, ref: "new-ref", ciphertext: "new-ref" });
  vi.mocked(f.secrets.delete).mockRejectedValueOnce(new Error("secret store unavailable"));
  await expect(f.manager.complete(actor, await begin(f), "code")).resolves.toBeUndefined();
  expect(f.getInstallation()?.ciphertext).toBe("new-ref");
  expect(f.cleanup.cleanups()).toEqual([{ ...credential(id, "sealed-token"), due: true }]);
  await f.runCleanupJobs();
  expect(f.secrets.delete).toHaveBeenLastCalledWith("sealed-token", stored(id));
});

it("keeps a completed disconnect successful when external cleanup needs a retry", async () => {
  const f = fixture();
  await f.manager.complete(actor, await begin(f), "code");
  const id = f.getInstallation()!.id as string;
  vi.mocked(f.secrets.delete).mockRejectedValueOnce(new Error("secret store unavailable"));
  await expect(f.manager.remove(actor, id)).resolves.toBeUndefined();
  expect(f.getInstallation()).toBeNull();
  expect(f.cleanup.cleanups()).toEqual([{ ...credential(id, "sealed-token"), due: true }]);
  await f.runCleanupJobs();
  expect(f.secrets.delete).toHaveBeenCalledTimes(2);
});

it("records the cleanup with the disconnect and removes it once the credential is deleted", async () => {
  const f = fixture();
  await f.manager.complete(actor, await begin(f), "code");
  const id = f.getInstallation()!.id as string;
  await f.manager.remove(actor, id);
  expect(f.cleanup.jobs.enqueueIn).toHaveBeenCalledWith(
    f.prisma,
    expect.objectContaining({
      name: "secret.cleanup",
      payload: credential(id, "sealed-token"),
      availableAt: expect.any(Date),
    }),
  );
  expect(f.cleanup.jobs.enqueueIn.mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(f.secrets.delete).mock.invocationCallOrder[0]!,
  );
  expect(f.cleanup.queued.size).toBe(0);
});

it("deletes a disconnected credential from the job when the process is lost after the commit", async () => {
  const f = fixture();
  await f.manager.complete(actor, await begin(f), "code");
  const id = f.getInstallation()!.id as string;
  f.loseProcessAfterCommit();
  await expect(f.manager.remove(actor, id)).rejects.toThrow("process lost after commit");
  expect(f.getInstallation()).toBeNull();
  expect(f.secrets.delete).not.toHaveBeenCalled();
  expect(f.cleanup.cleanups()).toEqual([{ ...credential(id, "sealed-token"), due: false }]);
  await f.runCleanupJobs();
  expect(f.secrets.delete).toHaveBeenCalledWith("sealed-token", stored(id));
});

it("deletes a replaced credential from the job when the process is lost after the commit", async () => {
  const f = fixture();
  await f.manager.complete(actor, await begin(f), "code");
  const id = f.getInstallation()!.id as string;
  vi.mocked(f.secrets.put).mockResolvedValueOnce({ id, ref: "new-ref", ciphertext: "new-ref" });
  f.loseProcessAfterCommit();
  await expect(f.manager.complete(actor, await begin(f), "code")).rejects.toThrow(
    "process lost after commit",
  );
  // The new credential was saved after all, so only the one it replaced is cleaned up.
  expect(f.getInstallation()?.ciphertext).toBe("new-ref");
  expect(f.secrets.delete).not.toHaveBeenCalled();
  expect(f.cleanup.cleanups()).toEqual([{ ...credential(id, "sealed-token"), due: false }]);
  await f.runCleanupJobs();
  expect(f.secrets.delete).toHaveBeenCalledTimes(1);
  expect(f.secrets.delete).toHaveBeenCalledWith("sealed-token", stored(id));
});

it("never deletes a credential an installation holds again, directly or from the job", async () => {
  const f = fixture();
  await f.manager.complete(actor, await begin(f), "code");
  const installation = { ...f.getInstallation()! };
  const id = installation.id as string;
  // The installation is back, holding the same credential, before the direct attempt reads it.
  f.prisma.messagingInstallation.deleteMany.mockImplementationOnce(async () => ({ count: 1 }));
  await f.manager.remove(actor, id);
  expect(f.secrets.delete).not.toHaveBeenCalled();
  expect(f.cleanup.queued.size).toBe(0);

  f.loseProcessAfterCommit();
  f.prisma.messagingInstallation.deleteMany.mockImplementationOnce(async () => ({ count: 1 }));
  await expect(f.manager.remove(actor, id)).rejects.toThrow("process lost after commit");
  expect(f.cleanup.queued.size).toBe(1);
  await f.runCleanupJobs();
  expect(f.secrets.delete).not.toHaveBeenCalled();
});

it("copies no sealed credential into a job when the store keeps it in the row", async () => {
  const f = fixture(false);
  await f.manager.complete(actor, await begin(f), "code");
  const id = f.getInstallation()!.id as string;
  vi.mocked(f.secrets.put).mockResolvedValueOnce({ id, ref: "new-ref", ciphertext: "new-ref" });
  await f.manager.complete(actor, await begin(f), "code");
  vi.mocked(f.secrets.delete).mockRejectedValueOnce(new Error("notification failed"));
  await expect(f.manager.remove(actor, id)).resolves.toBeUndefined();
  expect(f.secrets.delete).toHaveBeenCalledWith("sealed-token", id);
  expect(f.secrets.delete).toHaveBeenCalledWith("new-ref", id);
  expect(f.cleanup.jobs.enqueue).not.toHaveBeenCalled();
  expect(f.cleanup.jobs.enqueueIn).not.toHaveBeenCalled();
});

function credential(installationId: string, ref: string) {
  return { kind: "messaging_installation", recordId: installationId, ref };
}

/** What a remote store is given to find the entry: the record it was written for. */
function stored(recordId: unknown) {
  return expect.objectContaining({ recordId });
}
it("refuses a link that cannot finish as one the person can act on, saying why", async () => {
  const f = fixture();
  const forged = f.manager.complete(actor, "forged", "code");
  await expect(forged).rejects.toBeInstanceOf(MessagingInstallRefusedError);
  await expect(forged).rejects.toMatchObject({
    kind: "BAD_REQUEST",
    message: "This sign-in expired. Start it again.",
  });
  const state = await begin(f);
  f.setInstallation({
    id: "other",
    spaceId: "space-b",
    userId: "user-b",
    botId: "bot-b",
    ciphertext: "other-secret",
  });
  const held = f.manager.complete(actor, state, "code");
  await expect(held).rejects.toBeInstanceOf(MessagingInstallRefusedError);
  await expect(held).rejects.toMatchObject({
    kind: "CONFLICT",
    message: "Someone else already connected this workspace.",
  });
});
it("refuses a workspace another space installed first", async () => {
  const f = fixture();
  const state = await begin(f);
  f.prisma.messagingInstallation.create.mockRejectedValueOnce(
    Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
  );
  await expect(f.manager.complete(actor, state, "code")).rejects.toBeInstanceOf(
    MessagingInstallRefusedError,
  );
});
it("keeps a failure to save the installation a fault", async () => {
  const f = fixture();
  const state = await begin(f);
  const outage = new Error("Authorization expired: connection reset");
  f.prisma.messagingInstallation.create.mockRejectedValueOnce(outage);
  await expect(f.manager.complete(actor, state, "code")).rejects.toBe(outage);
});

/** A connection of a chat app that has a side of its own to end, and the call that ends it. */
function endedOnPlatform() {
  const f = fixture();
  const disconnect = vi.fn(async (_workspaceId: string, _signal: AbortSignal) => undefined);
  Object.assign(f.provider, { disconnect });
  const installation = {
    id: "installation-a",
    provider: "slack",
    workspaceId: "T1",
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId: "bot-a",
    ciphertext: "sealed-token",
  };
  f.setInstallation(installation);
  f.prisma.messagingInstallation.findMany.mockResolvedValue([installation] as never);
  return { ...f, disconnect };
}
type EndedOnPlatform = ReturnType<typeof endedOnPlatform>;

it.each([
  ["its owner disconnects it", (f: EndedOnPlatform) => f.manager.remove(actor, "installation-a")],
  [
    "its bot is deleted",
    (f: EndedOnPlatform) =>
      f.manager.removeForBot({ id: "bot-a", spaceId: actor.spaceId, userId: actor.userId }),
  ],
  ["its workspace is removed", (f: EndedOnPlatform) => f.manager.removeWorkspace("slack", "T1")],
])("tells the chat app a connection is over once it is removed, when %s", async (_, remove) => {
  const f = endedOnPlatform();
  const removedWhenTold: boolean[] = [];
  f.disconnect.mockImplementation(async () => {
    removedWhenTold.push(f.getInstallation() === null);
  });

  await remove(f);

  // Once, and only after the removal has committed.
  expect(removedWhenTold).toEqual([true]);
  expect(f.disconnect).toHaveBeenCalledWith("T1", expect.any(AbortSignal));
});

it("removes a connection all the same when the chat app cannot be told", async () => {
  const f = endedOnPlatform();
  f.disconnect.mockRejectedValue(Object.assign(new Error("refused"), { status: 403 }));

  await expect(f.manager.remove(actor, "installation-a")).resolves.toBeUndefined();

  expect(f.getInstallation()).toBeNull();
  expect(f.secrets.delete).toHaveBeenCalledWith("sealed-token", stored("installation-a"));
});

it("tells the chat app again after a failure that can pass", async () => {
  vi.useFakeTimers();
  try {
    const f = endedOnPlatform();
    f.disconnect.mockRejectedValueOnce(Object.assign(new Error("unavailable"), { status: 503 }));

    const removing = f.manager.remove(actor, "installation-a");
    await vi.advanceTimersByTimeAsync(1_000);
    await removing;

    expect(f.disconnect).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [
    "belongs to someone else",
    (f: EndedOnPlatform) => f.manager.remove({ ...actor, userId: "user-b" }, "installation-a"),
  ],
  [
    "changed before it could be removed",
    async (f: EndedOnPlatform) => {
      f.prisma.messagingInstallation.deleteMany.mockResolvedValueOnce({ count: 0 });
      await expect(f.manager.remove(actor, "installation-a")).rejects.toThrow("changed");
    },
  ],
])("tells the chat app nothing about a connection that %s", async (_, attempt) => {
  const f = endedOnPlatform();

  await attempt(f);

  expect(f.disconnect).not.toHaveBeenCalled();
});

it.each([
  [
    "someone else takes its workspace over",
    async (f: ReturnType<typeof fixture>) => {
      const state = await begin(f);
      heldElsewhere(f);
      await f.manager.complete(actor, state, "code");
    },
  ],
  [
    "its holder moves it to another bot",
    async (f: ReturnType<typeof fixture>) => {
      await f.manager.setBot(actor, await connected(f), "bot-b");
    },
  ],
])("leaves the chat app's side of a workspace alone when %s", async (_, change) => {
  const f = fixture(true, shared);
  const disconnect = vi.fn(async (_workspaceId: string, _signal: AbortSignal) => undefined);
  Object.assign(f.provider, { disconnect });

  await change(f);

  expect(disconnect).not.toHaveBeenCalled();
});

/** A workspace of the shared registration that someone else connected. */
function heldElsewhere(f: ReturnType<typeof fixture>) {
  f.setInstallation({
    id: "earlier",
    provider: "slack",
    workspaceId: "T1",
    spaceId: "space-b",
    userId: "user-b",
    botId: "bot-b",
    ciphertext: "earlier-sealed",
  });
}
it("seals a taken-over workspace under its new connection and cleans up the earlier one's value", async () => {
  const f = fixture(true, shared);
  const state = await begin(f);
  heldElsewhere(f);
  await f.manager.complete(actor, state, "code");
  const id = f.getInstallation()!.id as string;
  expect(id).not.toBe("earlier");
  expect(f.secrets.put).toHaveBeenCalledWith("fake-token", expect.anything(), { recordId: id });
  expect(f.secrets.delete).toHaveBeenCalledExactlyOnceWith("earlier-sealed", stored("earlier"));
  expect(f.cleanup.queued.size).toBe(0);
});
it("takes over nothing when the workspace's connection changed after it was read", async () => {
  const f = fixture(true, shared);
  const state = await begin(f);
  heldElsewhere(f);
  // The holder disconnected or reconnected between the read and the write.
  f.prisma.messagingInstallation.deleteMany.mockResolvedValueOnce({ count: 0 });
  await expect(f.manager.complete(actor, state, "code")).rejects.toBeInstanceOf(
    MessagingInstallRefusedError,
  );
  expect(f.prisma.messagingInstallation.create).not.toHaveBeenCalled();
  expect(f.secrets.delete).toHaveBeenCalledExactlyOnceWith(
    "sealed-token",
    stored(expect.any(String)),
  );
});
it("lets an owner of the Space who is no server admin connect where the sign-in shows they may", async () => {
  const f = fixture(true, { ...shared, isServerAdmin: async () => false });
  expect(await f.manager.canConnect(actor)).toBe(true);
  await f.manager.complete(actor, await begin(f), "code");
  expect(f.getInstallation()).toMatchObject({ workspaceId: "T1", userId: "user-a" });
});
/** A connection of the shared registration, about to move to another of its holder's bots. */
async function connected(f: ReturnType<typeof fixture>) {
  await f.manager.complete(actor, await begin(f), "code");
  f.prisma.bot.findFirst.mockResolvedValueOnce({ id: "bot-b", name: "Second" } as never);
  vi.mocked(f.secrets.put).mockResolvedValueOnce({ id: "", ref: "moved", ciphertext: "moved" });
  return f.getInstallation()!.id as string;
}
it("seals a connection's value again under the id its new bot gives it", async () => {
  const f = fixture(true, shared);
  const id = await connected(f);
  const moved = await f.manager.setBot(actor, id, "bot-b");
  expect(moved?.id).not.toBe(id);
  expect(f.getInstallation()).toMatchObject({ id: moved!.id, botId: "bot-b", ciphertext: "moved" });
  expect(f.secrets.load).toHaveBeenCalledWith("sealed-token", id);
  expect(f.secrets.put).toHaveBeenLastCalledWith("fake-token", expect.anything(), {
    recordId: moved!.id,
  });
  expect(f.secrets.delete).toHaveBeenCalledExactlyOnceWith("sealed-token", stored(id));
});
it("changes no bot when the connection changed after it was read", async () => {
  const f = fixture(true, shared);
  const id = await connected(f);
  f.prisma.messagingInstallation.updateMany.mockResolvedValueOnce({ count: 0 });
  await expect(f.manager.setBot(actor, id, "bot-b")).rejects.toMatchObject({ kind: "CONFLICT" });
  expect(f.getInstallation()).toMatchObject({ id, botId: "bot-a", ciphertext: "sealed-token" });
  expect(f.secrets.delete).toHaveBeenCalledExactlyOnceWith("moved", stored(expect.any(String)));
});
it("asks the person to try again when a connection changed as they disconnected it", async () => {
  const f = fixture();
  await f.manager.complete(actor, await begin(f), "code");
  const id = f.getInstallation()!.id as string;
  f.prisma.messagingInstallation.deleteMany.mockResolvedValueOnce({ count: 0 });
  await expect(f.manager.remove(actor, id)).rejects.toBeInstanceOf(ClientError);
  expect(f.secrets.delete).not.toHaveBeenCalled();
});
