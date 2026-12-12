/**
 * TeamSpeak rules and channel helpers, without database or network access (unit tested in __test__/teamspeak.test.js).
 *
 * @module services/teamspeaklogic
 */
import { TsRecord } from "./teamspeakquery.js";

/**
 * open: no match, nobody's talk power is set. live: the players talk, the coach is muted. with_coach: the players and the
 * coach talk. all_muted: nobody talks (Stream always talks).
 */
export type CommsState = "open" | "live" | "with_coach" | "all_muted";
/** "stream": a caster / streamer, who can always talk and is never muted. */
export type TeamSpeakRole = "player" | "coach" | "stream";
export const TEAMSPEAK_ROLES: readonly TeamSpeakRole[] = ["player", "coach", "stream"];
export const MATCH_PHASES = ["none", "live", "technical_pause", "tactical_timeout", "halftime", "overtime_break"] as const;
export type MatchPhaseName = (typeof MATCH_PHASES)[number];

export interface TeamSpeakChannel {
  cid: number;
  pid: number;
  name: string;
  /** "Parent/Child" path. */
  path: string;
  total_clients: number;
  /** Maximum number of clients, null when unlimited. */
  max_clients: number | null;
  /** Codec (4 = Opus Voice) and its quality (0 - 10), when listed with -voice. */
  codec: number | null;
  codec_quality: number | null;
}

/** A team's channel: at most 7 clients (5 players, coach, stream), Opus Voice at the best quality. */
export const TEAM_CHANNEL_MAX_CLIENTS = 7;
export const CODEC_OPUS_VOICE = 4;
export const TEAM_CHANNEL_CODEC_QUALITY = 10;

export type ChannelIssue = "max_clients" | "codec" | "codec_quality";

/** What differs from the settings of a team's channel (nothing when they are not known). */
export function channelIssues(channel: TeamSpeakChannel): ChannelIssue[] {
  const issues: ChannelIssue[] = [];
  if (channel.max_clients !== TEAM_CHANNEL_MAX_CLIENTS) issues.push("max_clients");
  if (channel.codec !== null && channel.codec !== CODEC_OPUS_VOICE) issues.push("codec");
  if (channel.codec_quality !== null && channel.codec_quality !== TEAM_CHANNEL_CODEC_QUALITY) issues.push("codec_quality");
  return issues;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rules

export function phaseToCommsState(phase: MatchPhaseName): CommsState {
  switch (phase) {
    case "live":
      return "live";
    case "technical_pause":
      return "all_muted";
    case "tactical_timeout":
    case "halftime":
    case "overtime_break":
      return "with_coach";
    default:
      return "open";
  }
}

export function canTalk(state: CommsState, role: TeamSpeakRole): boolean {
  if (role === "stream") return true;
  switch (state) {
    case "open":
      return true;
    case "live":
      return role === "player";
    case "with_coach":
      return role === "player" || role === "coach";
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Channels

/** channellist records -> channels with their "Parent/Child" path. */
export function parseChannelList(records: TsRecord[]): TeamSpeakChannel[] {
  const channels: TeamSpeakChannel[] = records
    .filter((r) => r.cid !== undefined)
    .map((r) => {
      const maxClients = r.channel_maxclients === undefined ? -1 : Number(r.channel_maxclients);
      return {
        cid: Number(r.cid),
        pid: Number(r.pid ?? 0),
        name: r.channel_name ?? "",
        path: r.channel_name ?? "",
        total_clients: Number(r.total_clients ?? 0),
        // -1: unlimited.
        max_clients: maxClients < 0 ? null : maxClients,
        codec: r.channel_codec === undefined ? null : Number(r.channel_codec),
        codec_quality: r.channel_codec_quality === undefined ? null : Number(r.channel_codec_quality)
      };
    });
  const byId: Map<number, TeamSpeakChannel> = new Map(channels.map((c) => [c.cid, c]));
  for (const channel of channels) {
    const names: string[] = [channel.name];
    const seen: Set<number> = new Set([channel.cid]);
    let parent = byId.get(channel.pid);
    while (parent && !seen.has(parent.cid)) {
      names.unshift(parent.name);
      seen.add(parent.cid);
      parent = byId.get(parent.pid);
    }
    channel.path = names.join("/");
  }
  return channels;
}

export const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The channel with this name (exact, then case-insensitive), or with this "Parent/Child" path when several channels share
 * the name. Null when there is none or the name is ambiguous.
 */
export function resolveChannel(channels: TeamSpeakChannel[], name: string): TeamSpeakChannel | null {
  const wanted = name.trim();
  if (!wanted) return null;
  for (const matches of [
    channels.filter((c) => c.name === wanted),
    channels.filter((c) => sameName(c.name, wanted)),
    channels.filter((c) => sameName(c.path, wanted))
  ]) {
    if (matches.length === 1) return matches[0];
  }
  return null;
}

function levenshtein(a: string, b: string): number {
  let previous: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current: number[] = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
}

/** Channels whose name is closest to the one given, to propose when it cannot be found. */
export function suggestChannels(channels: TeamSpeakChannel[], name: string, max: number = 5): TeamSpeakChannel[] {
  const wanted = name.trim().toLowerCase();
  const score = (c: TeamSpeakChannel): number => {
    const channelName = c.name.trim().toLowerCase();
    if (!wanted || channelName.includes(wanted) || wanted.includes(channelName)) return 0;
    return levenshtein(channelName, wanted);
  };
  return channels
    .map((c) => ({ c, s: score(c) }))
    .sort((x, y) => x.s - y.s || x.c.path.localeCompare(y.c.path))
    .slice(0, max)
    .map((x) => x.c);
}

