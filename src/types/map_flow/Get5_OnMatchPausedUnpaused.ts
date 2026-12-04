export interface Get5_OnMatchPausedUnpaused {
  event: string
  matchid: string
  map_number: number
  team: string
  pause_type: string
  /** MatchZy (not in Get5): tactical timeouts used by each team. */
  tactical_timeouts?: {
    team1: { used: number, max: number }
    team2: { used: number, max: number }
    overtime: boolean
  }
}
