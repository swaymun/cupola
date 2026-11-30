/**
 * Stands in for upstream's `components/chat/guestShareAvailability.ts` (standIns.ts): no
 * environment offers Share with guest in Chrome. Guests arrive through T3 Connect's hosted relay,
 * and the host refuses `guestShare.create` to a browser. The chat header, the chat list's menu and
 * the command palette all ask this atom.
 */
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

const never = Atom.make(false).pipe(Atom.withLabel("guest-share:available:cupola"));

export const canShareWithGuestAtom = Atom.family((_environmentId: EnvironmentId) => never);
