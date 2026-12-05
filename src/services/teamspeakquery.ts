/**
 * Minimal TeamSpeak 3 ServerQuery client (raw protocol, port 10011 by default).
 *
 * @module services/teamspeakquery
 */
import net from "net";

/** ServerQuery error ids that mean "nothing found" or "already there" rather than a failure. */
export const TS_ERROR_EMPTY_RESULT = 1281;
export const TS_ERROR_INVALID_CHANNEL = 768;
export const TS_ERROR_DUPLICATE_ENTRY = 1282;
export const TS_ERROR_FLOODING = 524;

/**
 * ServerQuery flood protection: by default a client whose IP is not in query_ip_allowlist.txt may send 10 commands
 * every 3 seconds. Commands are spaced out to stay under it, and one refused for flooding is sent again after the wait.
 */
const FLOOD_COMMANDS = 9;
const FLOOD_WINDOW_MS = 3000;
const FLOOD_RETRIES = 5;

export type TsRecord = Record<string, string>;

export class TeamSpeakQueryError extends Error {
  constructor(public readonly id: number, message: string, public readonly command: string) {
    super(`TeamSpeak error ${id} on ${command}: ${message}`);
  }
}

const ESCAPES: Array<[string, string]> = [
  ["\\", "\\\\"],
  ["/", "\\/"],
  [" ", "\\s"],
  ["|", "\\p"],
  ["\u0007", "\\a"],
  ["\b", "\\b"],
  ["\f", "\\f"],
  ["\n", "\\n"],
  ["\r", "\\r"],
  ["\t", "\\t"],
  ["\v", "\\v"]
];
const ESCAPE_MAP: Map<string, string> = new Map(ESCAPES);
const UNESCAPE_MAP: Map<string, string> = new Map(ESCAPES.map(([raw, escaped]) => [escaped[1], raw]));

/** Escapes a parameter value as ServerQuery expects. */
export function tsEscape(value: string | number): string {
  let result = "";
  for (const c of String(value)) result += ESCAPE_MAP.get(c) ?? c;
  return result;
}

export function tsUnescape(value: string): string {
  if (!value.includes("\\")) return value;
  let result = "";
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === "\\" && i < value.length - 1) {
      const next = value[++i];
      result += UNESCAPE_MAP.get(next) ?? next;
    } else {
      result += c;
    }
  }
  return result;
}

/** "a=1 b=x\sy|a=2 -flag" -> [{a: "1", b: "x y"}, {a: "2", "-flag": ""}] */
export function parseRecords(data: string): TsRecord[] {
  const records: TsRecord[] = [];
  if (!data.trim()) return records;
  for (const entry of data.split("|")) {
    const record: TsRecord = {};
    for (const field of entry.split(" ")) {
      if (!field) continue;
      const equals = field.indexOf("=");
      if (equals < 0) record[field] = "";
      else record[field.slice(0, equals)] = tsUnescape(field.slice(equals + 1));
    }
    if (Object.keys(record).length) records.push(record);
  }
  return records;
}

/** Builds "command key=value ... -flag" with escaped values; undefined / null values are left out. */
export function buildCommand(
  name: string,
  params: Record<string, string | number | undefined | null> = {},
  flags: string[] = []
): string {
  const parts: string[] = [name];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    parts.push(`${key}=${tsEscape(value)}`);
  }
  return parts.concat(flags).join(" ");
}

interface PendingCommand {
  command: string;
  resolve: (records: TsRecord[]) => void;
  reject: (error: Error) => void;
  retries: number;
}

/** When the last commands were sent to each host: the flood limit is per IP, so shared by its connections. */
const sentAtByHost: Map<string, number[]> = new Map();

/** One ServerQuery connection. Commands are sent one at a time, in order. */
export class TeamSpeakQueryClient {
  private socket: net.Socket | null = null;
  private buffer = "";
  private dataLines: string[] = [];
  private queue: PendingCommand[] = [];
  private current: PendingCommand | null = null;
  private greeted = false;
  private greetingWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null;
  private closed = false;
  private sendTimer: NodeJS.Timeout | null = null;
  /** Closes the connection when the server does not answer the greeting or a command in time. */
  private answerTimer: NodeJS.Timeout | null = null;
  lastActivity: number = Date.now();

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly timeoutMs: number = 8000,
    private readonly floodCommands: number = FLOOD_COMMANDS,
    private readonly floodWindowMs: number = FLOOD_WINDOW_MS
  ) {}

  get isOpen(): boolean {
    return this.socket != null && !this.closed;
  }

  /** True while a command is waiting to be sent or answered. */
  get isBusy(): boolean {
    return this.current != null || this.queue.length > 0;
  }

  private get sentAt(): number[] {
    let sentAt = sentAtByHost.get(this.host);
    if (!sentAt) sentAtByHost.set(this.host, (sentAt = []));
    return sentAt;
  }

  private waitForAnswer(what: string): void {
    if (this.answerTimer) clearTimeout(this.answerTimer);
    this.answerTimer = setTimeout(
      () => this.close(new Error(`TeamSpeak ${this.host}:${this.port} did not answer ${what} in time.`)),
      this.timeoutMs
    );
  }

  private stopWaiting(): void {
    if (this.answerTimer) clearTimeout(this.answerTimer);
    this.answerTimer = null;
  }

  /** Opens the connection and waits for the ServerQuery greeting. */
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      socket.setEncoding("utf8");
      this.greetingWaiter = { resolve, reject };
      this.waitForAnswer("the connection");
      socket.on("data", (chunk: string) => this.onData(chunk));
      socket.on("error", (error) => this.close(error));
      socket.on("close", () =>
        this.close(
          new Error(
            this.greeted
              ? `TeamSpeak ${this.host}:${this.port} closed the connection.`
              : `TeamSpeak ${this.host}:${this.port} refused the connection: its IP may be banned for flooding (add it to ` +
                "query_ip_allowlist.txt on the TeamSpeak server) or the port is not the ServerQuery port."
          )
        )
      );
    });
  }

  /** Runs a command and returns its records. Throws a TeamSpeakQueryError when the server answers with an error. */
  execute(command: string): Promise<TsRecord[]> {
    if (!this.isOpen) return Promise.reject(new Error("TeamSpeak connection is closed."));
    return new Promise((resolve, reject) => {
      this.queue.push({ command, resolve, reject, retries: 0 });
      this.sendNext();
    });
  }

  /** Like execute, but "database empty result set" gives no records instead of an error. */
  async query(command: string): Promise<TsRecord[]> {
    try {
      return await this.execute(command);
    } catch (error) {
      if (error instanceof TeamSpeakQueryError && error.id === TS_ERROR_EMPTY_RESULT) return [];
      throw error;
    }
  }

  close(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.stopWaiting();
    if (this.sendTimer) clearTimeout(this.sendTimer);
    this.sendTimer = null;
    const error = reason ?? new Error("TeamSpeak connection closed.");
    if (this.greetingWaiter) {
      this.greetingWaiter.reject(error);
      this.greetingWaiter = null;
    }
    this.current?.reject(error);
    this.current = null;
    for (const pending of this.queue) pending.reject(error);
    this.queue = [];
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.removeAllListeners("close");
      socket.on("error", () => undefined);
      if (this.greeted && !socket.destroyed) socket.end("quit\n");
      socket.destroy();
    }
  }

  private sendNext(): void {
    if (this.current || this.sendTimer || !this.greeted || !this.socket || this.closed) return;
    if (!this.queue.length) return;
    // Wait when the last commands sent to the host would go over the flood limit.
    const now = Date.now();
    const sentAt = this.sentAt;
    while (sentAt.length && now - sentAt[0] >= this.floodWindowMs) sentAt.shift();
    if (sentAt.length >= this.floodCommands) {
      this.sendTimer = setTimeout(() => {
        this.sendTimer = null;
        this.sendNext();
      }, sentAt[0] + this.floodWindowMs - now + 10);
      return;
    }
    const next = this.queue.shift()!;
    this.current = next;
    this.dataLines = [];
    this.lastActivity = now;
    sentAt.push(now);
    this.waitForAnswer(next.command.split(" ")[0]);
    this.socket.write(next.command + "\n");
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r/g, "");
      this.buffer = this.buffer.slice(newline + 1);
      this.onLine(line);
    }
  }

  private onLine(line: string): void {
    if (!line) return;
    this.lastActivity = Date.now();
    if (!this.greeted) {
      // "TS3", then "Welcome to the TeamSpeak 3 ServerQuery interface...".
      if (line.startsWith("Welcome")) {
        this.greeted = true;
        this.stopWaiting();
        this.greetingWaiter?.resolve();
        this.greetingWaiter = null;
        this.sendNext();
      } else if (line.startsWith("error ")) {
        // Refused before the greeting, e.g. "you are banned" after flooding.
        const error = parseRecords(line.slice(6))[0] ?? {};
        const message = (error.msg ?? "connection refused") + (error.extra_msg ? ` (${error.extra_msg})` : "");
        this.close(
          new TeamSpeakQueryError(
            Number(error.id) || -1,
            `${message}. Add the IP of the API to query_ip_allowlist.txt on the TeamSpeak server to avoid flood bans.`,
            "connect"
          )
        );
      }
      return;
    }
    if (line.startsWith("notify")) return;
    const pending = this.current;
    if (!pending) return;
    if (!line.startsWith("error ")) {
      this.dataLines.push(line);
      return;
    }
    this.stopWaiting();
    const error = parseRecords(line.slice(6))[0] ?? {};
    const id = Number(error.id);
    this.current = null;
    if (id === 0) {
      pending.resolve(parseRecords(this.dataLines.join("|")));
    } else if (id === TS_ERROR_FLOODING && pending.retries < FLOOD_RETRIES) {
      // "client is flooding (please wait 1 seconds)": sent again first, after the wait.
      const seconds = Number(/wait (\d+)/.exec(`${error.msg ?? ""} ${error.extra_msg ?? ""}`)?.[1]) || 1;
      pending.retries++;
      this.queue.unshift(pending);
      this.sendTimer = setTimeout(() => {
        this.sendTimer = null;
        this.sentAt.length = 0;
        this.sendNext();
      }, seconds * 1000 + 100);
      return;
    } else {
      const message = (error.msg ?? "unknown error") + (error.extra_msg ? ` (${error.extra_msg})` : "");
      pending.reject(new TeamSpeakQueryError(Number.isFinite(id) ? id : -1, message, pending.command.split(" ")[0]));
    }
    this.sendNext();
  }
}
