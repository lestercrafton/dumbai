'use client';
import {useEffect,useState} from 'react';
// Display only. Shows why Big Vin's line differs from the market, from /api/gap-watch.
type Item={gameId:string;sport:string;gap:number;modelLeans:string;checkedAt:string;explanation:{classification:string;categories:string[];reason:string;sources:{url:string;label:string}[];confidence:number}};
let feedCache:Promise<Item[]>|null=null;
function loadFeed():Promise<Item[]>{
 if(!feedCache)feedCache=fetch('/api/gap-watch').then(r=>r.ok?r.json():{games:[]}).then((d:any)=>(d.games||[]) as Item[]).catch(()=>[]);
 return feedCache;
}
export function useGapWatch(gameId:string,sport:string){
 const [item,setItem]=useState<Item|null>(null);
 useEffect(()=>{let live=true;void loadFeed().then(all=>{if(live)setItem(all.find(g=>String(g.gameId)===String(gameId)&&g.sport===sport)??null);});return()=>{live=false;};},[gameId,sport]);
 return item;
}
export function GapWatchFlag({gameId,sport}:{gameId:string,sport:string}){
 const item=useGapWatch(gameId,sport);
 if(!item)return null;
 const c=item.explanation.classification;
 return <span className="subline news-flag">{c==='explained'?'Gap explained':c==='unexplained'?'Unexplained gap':'Gap unclear'}</span>;
}
export default function GapWatchPanel({gameId,sport}:{gameId:string,sport:string}){
 const item=useGapWatch(gameId,sport);
 if(!item)return null;
 const e=item.explanation;
 return <section className="news-review"><h4>{e.classification==='explained'?'Gap explained':e.classification==='unexplained'?'Unexplained gap':'Gap unclear'} · model is {Math.abs(item.gap).toFixed(1)} pts off the market, leaning {item.modelLeans}</h4>
  <p>{e.reason}</p>
  {e.sources.length>0&&<ul>{e.sources.map(s=><li key={s.url}><a href={s.url} target="_blank" rel="noreferrer">{s.label} ↗</a></li>)}</ul>}
  <p className="fine">Read {new Date(item.checkedAt).toLocaleString()}. Display only: the pick, stake and ranking are unchanged.{e.classification==='unexplained'?' An unexplained gap may be a real edge or just model error.':''}</p></section>;
}
