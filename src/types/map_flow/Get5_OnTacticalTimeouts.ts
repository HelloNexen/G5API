/** MatchZy (not in Get5): the tactical timeouts used by each team changed. */
export interface Get5_OnTacticalTimeouts {
  event: string
  matchid: string
  map_number: number
  tactical_timeouts: {
    team1: { used: number, max: number }
    team2: { used: number, max: number }
    overtime: boolean
  }
}
