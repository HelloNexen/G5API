/**
 * MatchZy (not in Get5): what the match is doing, sent when it changes and again every 30 seconds while a map is live.
 * none: no live map; live: rounds being played; technical_pause: a technical pause (also from the panel or an admin) in
 * effect; tactical_timeout; halftime; overtime_break: between regulation and an overtime, or between overtimes.
 */
export interface Get5_OnMatchPhase {
  event: string
  matchid: string
  map_number: number
  phase: "none" | "live" | "technical_pause" | "tactical_timeout" | "halftime" | "overtime_break"
  team: "team1" | "team2" | "none"
  round_number: number
}
