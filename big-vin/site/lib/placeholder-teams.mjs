/** ESPN placeholder participants. Before a playoff or championship pairing is
 * set, ESPN lists "TBA"/"TBD" teams: the shared ids 112350 and 112351 in college
 * football, or a negative id such as -2. A forecast captured against one of
 * these is not a forecast for the real game, so none is captured until both
 * real teams are on the schedule (see service.ts). */
export const PLACEHOLDER_TEAM_IDS=Object.freeze(['112350','112351']);
const TBA=/^(tba|tbd|to be announced|to be determined)$/i;
export function isPlaceholderTeamId(id){
 if(id===null||id===undefined)return true;
 const raw=String(id).split(':').at(-1).trim();
 // NFL forecasts key teams by abbreviation (BUF, KC): those are real teams, not placeholders.
 return raw===''||/^-\d+$/.test(raw)||TBA.test(raw)||PLACEHOLDER_TEAM_IDS.includes(raw);
}
export function isPlaceholderTeam(team){
 if(!team||typeof team!=='object')return true;
 return isPlaceholderTeamId(team.id)||[team.name,team.abbreviation,team.shortName,team.displayName].some(v=>typeof v==='string'&&TBA.test(v.trim()));
}
/** True when either side of a saved forecast is a placeholder. */
export function hasPlaceholderIdentity(f){
 return isPlaceholderTeamId(f?.homeId)||isPlaceholderTeamId(f?.awayId)||[f?.home,f?.away].some(v=>typeof v==='string'&&TBA.test(v.trim()));
}
/** ESPN marks a not-yet-set kickoff with timeValid:false and a midnight-Eastern
 * placeholder time. Wait for the real kickoff, except on game day itself, so a
 * game whose time is never published still gets a forecast. */
export function kickoffPending(g,now=Date.now()){
 if(g?.startTimeTbd!==true)return false;
 const day=v=>new Date(v).toLocaleDateString('en-CA',{timeZone:'America/New_York'});
 return day(g.startTime)>day(now);
}
/** A forecast whose fair line rests on a placeholder or unrated team: ESPN TBA ids, a team
 * missing from the rating set, or a zero-centered prior standing in for a team's rating.
 * Such a card is shown as low evidence: never ranked, starred or staked. */
export function restsOnUnratedTeam(f){
 if(!f)return false;
 const p=f.projection??{};
 return hasPlaceholderIdentity(f)||(Array.isArray(p.missingTeams)&&p.missingTeams.length>0)||['one-prior','both-prior'].includes(f.ratingCoverage??p.ratingCoverage);
}
export const LOW_EVIDENCE_NOTE='Low evidence: this forecast was built against a placeholder or unrated team, so its fair line is not reliable. Not ranked or starred; graded only.';
