// Display-only feed: why does the model disagree with the market? Written by the "Big Vin gap watch"
// GitHub Action (big-vin/scripts/gap-watch.mjs). Nothing here feeds picks, staking, sims, bankroll or ranking.
const FEED='https://raw.githubusercontent.com/lestercrafton/dumbai/main/big-vin/data/gap-watch/latest.json';
const SPORTS=['nfl','cfb','nba','wnba','cbb','nhl','mlb'];
export async function GET(request:Request){
 const p=new URL(request.url).searchParams;const sport=p.get('sport');const gameId=p.get('gameId');
 if(sport&&!SPORTS.includes(sport))return Response.json({error:'Unsupported sport'},{status:400});
 let feed:any=null;
 try{const r=await fetch(FEED,{headers:{'user-agent':'big-vin-site'},cf:{cacheTtl:300,cacheEverything:true}} as RequestInit);if(r.ok)feed=await r.json();}catch(e){console.error('Gap watch feed read failed',e);}
 if(!feed)return Response.json({error:'Gap watch feed temporarily unavailable.',games:[]},{status:503,headers:{'Cache-Control':'no-store'}});
 const games=(feed.games||[]).filter((g:any)=>(!sport||g.sport===sport)&&(!gameId||String(g.gameId)===gameId));
 return Response.json({schema:feed.schema,generatedAt:feed.generatedAt,llm:feed.llm,thresholds:feed.thresholds,sport:sport||'all',count:games.length,games},{headers:{'Cache-Control':'public, max-age=120'}});
}
