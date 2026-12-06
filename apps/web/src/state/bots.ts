import { createBotEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations, environmentSummaries } from "./presentation";

export const botEnvironment = createBotEnvironmentAtoms(connectionAtomRuntime);

export const botsEnvironmentIdsAtom = Atom.make((get) => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  return connectedIds.filter((id) => configs.get(id)?.environment.capabilities.bots === true);
}).pipe(Atom.withLabel("web-bots:capable-environment-ids"));
