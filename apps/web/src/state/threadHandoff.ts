import { supportsCloudExecution } from "@t3tools/client-runtime/cloud-environments";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { createThreadHandoffEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { createThreadDialog } from "../components/chat/threadOverlayRetention";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { providersIgnoringCheckedAtAtom } from "./server";

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(connectionAtomRuntime);

/** Whether `environmentId` offers links or Cloud providers and this client may move threads. */
export const canMoveThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(threadHandoffEnvironment.start.permissionAtom(environmentId)) &&
      (offersLinkedEnvironments(
        get(environmentPresentations.serverConfigsAtom).get(environmentId),
      ) ||
        get(providersIgnoringCheckedAtAtom(environmentId)).some(
          (provider) => provider.enabled && supportsCloudExecution(provider.cloudCapabilities),
        )),
  ).pipe(Atom.withLabel(`thread-handoff:available:${environmentId}`)),
);

export function readCanMoveThreads(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(canMoveThreadsAtom(environmentId));
}

export const threadHandoffDialog = createThreadDialog("thread-handoff:dialog-thread");
export const openThreadHandoffDialog = threadHandoffDialog.open;

/** Failed moves this client closed, hidden until the environment clears them. */
export const dismissedThreadHandoffsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-handoff:dismissed"),
);
