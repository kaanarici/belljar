// SPDX-License-Identifier: Apache-2.0
// What a server remembers of its rooms. Whoever has its key can find a room again without the link, and see how it
// ended, even if that was while the server was not running.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./storage/home.ts";
import { lastRoomIn } from "./storage/request-log.ts";
import { findRoom, homeOf } from "./supervision/rooms.ts";

export interface RoomRecord {
  readonly id: string;
  /** The secret part of the room's link. */
  readonly token: string;
  readonly site: string;
  readonly note?: string;
  readonly opened: string;
  readonly closed?: string;
  /** Why it was closed. */
  readonly why?: string;
}

const PLACE = join(HOME, "records");
const CHECK_MS = 1_000;
const fileOf = (id: string) => join(PLACE, `${id}.json`);

function readRecords(): RoomRecord[] {
  return readdirSync(PLACE).flatMap((name) => {
    try {
      return [JSON.parse(readFileSync(join(PLACE, name), "utf8"))];
    } catch {
      // It was deleted just now, or cut off by a full disk or a power failure.
      return [];
    }
  });
}

export class RoomRecords {
  readonly #open = new Map<string, RoomRecord>();

  constructor(
    private readonly logOf: (id: string) => string,
    private readonly onClosed: (record: RoomRecord) => void,
  ) {
    mkdirSync(PLACE, { recursive: true, mode: 0o700 });
    for (const record of readRecords()) if (!record.closed) this.#open.set(record.id, record);
    setInterval(() => this.#findClosed(), CHECK_MS).unref();
  }

  /** Call this before the room opens, so that its link is not lost if the server ends meanwhile. */
  save(record: RoomRecord): void {
    writeFileSync(fileOf(record.id), JSON.stringify(record), { mode: 0o600 });
  }
  /** Call this once the room is open. */
  follow(record: RoomRecord): void {
    this.#open.set(record.id, record);
  }
  /** Call this before the files of the room are deleted, because its log says why it ended. */
  forget(id: string): void {
    this.#findClosed();
    rmSync(fileOf(id), { force: true });
  }

  tokenOf(id: string): string | undefined {
    return this.#open.get(id)?.token;
  }
  /** The closed rooms, the last one first. */
  closed(): RoomRecord[] {
    this.#findClosed();
    const at = ({ closed = "" }: RoomRecord) => closed;
    return readRecords()
      .filter(at)
      .sort((a, b) => at(b).localeCompare(at(a)));
  }

  /** Rooms are separate processes and do not report to the server, so it has to look. */
  #findClosed(): void {
    for (const record of this.#open.values()) {
      if (findRoom(homeOf(record.id))) continue;
      const { room, at, why } = lastRoomIn(this.logOf(record.id)) ?? {};
      const closed = {
        ...record,
        closed: room === "closed" && at ? at : new Date().toISOString(),
        why: why ?? "it was killed",
      };
      this.#open.delete(record.id);
      this.onClosed(closed);
      try {
        this.save(closed);
      } catch {
        // The disk is full. The server has to go on, and the next one looks for this room again.
      }
    }
  }
}
