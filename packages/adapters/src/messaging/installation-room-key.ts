/**
 * A connected workspace's room, keyed under its connection: a later connection of the same
 * workspace by someone else never reuses a previous owner's rooms.
 */
export function installationRoomKey(installationId: string, roomKey: string): string {
  return `${installationId}:${roomKey}`;
}

/** The connection a room is keyed under; none for a room of the deployment's own app. */
export function installationOfRoomKey(roomKey: string): string | undefined {
  return /^([0-9a-f]{32}):/.exec(roomKey)?.[1];
}
