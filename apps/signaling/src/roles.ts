// Roles in a meeting: who is host, and who may act on whom. Only rules here; rooms.ts applies them.
//
// Who is host:
//   - The meeting's creator (a signed-in account; the join token says so) whenever they are in it. A
//     creator who joins takes the role back from whoever has it, unless a host chose that person.
//   - Otherwise the first person in. Meetings started as a guest have no creator to come back.
//   - When the host leaves for good (hangs up, is removed, or does not come back within the reconnect
//     grace period), the role passes on: to the creator's account if it is there, else to a
//     moderator, else to whoever has been in the meeting longest. A host who is only reconnecting
//     keeps it.
//
// Who may act on whom (muting, lowering a hand, removing): the host on anyone else; a moderator on
// participants only. Only the host changes roles, locks the meeting or switches the waiting room on.
// Nobody acts on themselves this way: their own controls do that.
//
// Who waits to be let in (mustWait): guests always, everyone while the waiting room is on. The host
// and moderators admit or deny them (canAdmit).
//
// Roles, the lock and the list of removed accounts last as long as the meeting is open (in memory),
// like everything else about a room.

import type { Role } from "@together/shared";

export { canModerate } from "@together/shared";

/** The part of a room member these rules look at. */
export type RoleHolder = {
  id: string;
  role: Role;
  /** The account that created the meeting (from the join token). */
  creator: boolean;
};

/** What a room remembers about moderation while it is open. */
export type RoomRules = {
  /** Newcomers are refused (people reconnecting within the grace period, and the creator, still get in). */
  locked: boolean;
  /** Accounts removed from the meeting; they cannot come back while it is open. */
  removed: Set<string>;
  /** The host was handed the role by the previous host, so the creator joining does not take it back. */
  hostByChoice: boolean;
  /** Everyone asks to join, not only guests (the host's choice; off when the meeting starts). */
  waitingRoom: boolean;
};

export const newRoomRules = (): RoomRules => ({
  locked: false,
  removed: new Set(),
  hostByChoice: false,
  waitingRoom: false,
});

/**
 * Whether someone joining must wait to be let in: guests always, and everyone while the waiting room is
 * on. Never the meeting's creator, nor the first person into an empty meeting (nobody could let them in).
 */
export const mustWait = (
  newcomer: { creator: boolean; userId: string | null },
  roomIsEmpty: boolean,
  rules: RoomRules | undefined,
): boolean => !roomIsEmpty && !newcomer.creator && (newcomer.userId === null || (rules?.waitingRoom ?? false));

/**
 * The role of someone joining a room with these members (in the order they joined), and the host
 * who must step down to moderator for them, if any.
 */
export function roleForNewcomer(
  members: RoleHolder[],
  newcomer: { creator: boolean },
  rules: RoomRules,
): { role: Role; demote?: RoleHolder } {
  const host = members.find((m) => m.role === "host");
  if (!host) return { role: "host" };
  if (!newcomer.creator) return { role: "participant" };
  // The creator comes back: they take the host role, unless the creator already has it (another tab)
  // or the host was chosen by a host. Then they help run it as a moderator.
  if (host.creator || rules.hostByChoice) return { role: "moderator" };
  return { role: "host", demote: host };
}

/** Who becomes host when the host leaves, from the members left (in the order they joined). */
export const nextHost = <M extends RoleHolder>(members: M[]): M | undefined =>
  members.find((m) => m.creator) ?? members.find((m) => m.role === "moderator") ?? members[0];
