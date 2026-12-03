"""Big Vin news-sentiment paper ledger (research only).

Reads each upcoming NBA / men's college basketball game's last 7 days of free news (ESPN news archive with full
stories, ESPN box scores of recent games, ESPN current injury report, Google News RSS headlines) as of the run time,
asks SubQ Savant for per-team sentiment and line view, and records a PAPER bet at the line seen at that moment.
Later runs grade earlier rows with the ESPN final score and closing spread.

It never touches Big Vin's live picks, stars, ranking, staking, bankroll or site. Output: news-edge/ledger/*.jsonl.
Env: SUBQ_API_KEY (required for scoring). Usage: python news-edge/paper.py [--sports nba,cbb] [--max-games N]
"""
import json, os, re, sys, html, time, datetime as dt, urllib.request, urllib.parse, concurrent.futures as cf
import xml.etree.ElementTree as ET
ROOT=os.path.dirname(os.path.abspath(__file__)); LEDGER=os.path.join(ROOT,'ledger')
PATHS={'nba':('basketball','nba'),'cbb':('basketball','mens-college-basketball')}
LEAGUE={'nba':'NBA','cbb':"NCAA Men's Basketball"}
CT=dt.timezone(dt.timedelta(hours=-6)); UTC=dt.timezone.utc
UA={'User-Agent':'big-vin-research/1.0 (news paper ledger)'}
PRICE_IN,PRICE_OUT,PRICE_CACHED=0.10/1e6,0.50/1e6,0.01/1e6
MODEL='subq-savant-1.4'
def now(): return dt.datetime.now(UTC)
def iso(s): return dt.datetime.fromisoformat(s.replace('Z','+00:00')) if s else None
def get_json(u,tries=3):
    for k in range(tries):
        try: return json.load(urllib.request.urlopen(urllib.request.Request(u,headers=UA),timeout=30))
        except Exception: time.sleep(1+2*k)
    return None
def get_text(u):
    try: return urllib.request.urlopen(urllib.request.Request(u,headers=UA),timeout=30).read().decode('utf-8','replace')
    except Exception: return None
def clean(s): return html.unescape(re.sub(r'<[^>]+>',' ',s or '')).replace('\xa0',' ')
def num(x):
    try: return float(str(x).replace('PK','0'))
    except Exception: return None
# ---------- market ----------
def core_odds(sport,gid):
    a,b=PATHS[sport]; j=get_json(f'https://sports.core.api.espn.com/v2/sports/{a}/leagues/{b}/events/{gid}/competitions/{gid}/odds')
    i=next((x for x in (j or {}).get('items',[]) if x.get('homeTeamOdds')),None)
    if not i: return None
    h=i['homeTeamOdds']; aw=i.get('awayTeamOdds') or {}
    cur=num(i.get('spread'))
    return {'provider':(i.get('provider') or {}).get('name'),'open':num((h.get('open') or {}).get('pointSpread',{}).get('american')),
            'current':cur,'close':num((h.get('close') or {}).get('pointSpread',{}).get('american')),
            'home_price':num(h.get('spreadOdds')) or num((h.get('current') or {}).get('spread',{}).get('american')),
            'away_price':num(aw.get('spreadOdds')) or num((aw.get('current') or {}).get('spread',{}).get('american'))}
def scoreboard(sport,day):
    a,b=PATHS[sport]; g='&groups=50' if sport=='cbb' else ''
    j=get_json(f'https://site.api.espn.com/apis/site/v2/sports/{a}/{b}/scoreboard?dates={day:%Y%m%d}&limit=1000{g}') or {}
    out=[]
    for e in j.get('events',[]):
        c=e['competitions'][0]; tm={x['homeAway']:x for x in c['competitors']}
        out.append({'id':e['id'],'start':e['date'],'state':c['status']['type']['state'],'neutral':c.get('neutralSite',False),
            'home':{'id':tm['home']['team']['id'],'name':tm['home']['team']['displayName'],'score':tm['home'].get('score')},
            'away':{'id':tm['away']['team']['id'],'name':tm['away']['team']['displayName'],'score':tm['away'].get('score')}})
    return out
# ---------- news ----------
def espn_news(cutoff,days=7):
    items=[];W=cutoff-dt.timedelta(days=days)
    for off in range(0,3000,50):
        j=get_json(f'https://now.core.api.espn.com/v1/sports/news?sport=basketball&limit=50&offset={off}') or {}
        hs=j.get('headlines',[])
        if not hs: break
        for a in hs:
            p=iso(a.get('published')); m=iso(a.get('lastModified')) or p
            if not p or p<W or m>=cutoff: continue
            cats=a.get('categories',[])
            items.append({'type':a.get('type'),'league':[c.get('description') for c in cats if c.get('type')=='league'],
              'teams':[str(c.get('teamId')) for c in cats if c.get('type')=='team' and c.get('teamId')],
              'published':a['published'],'headline':a.get('headline'),'description':a.get('description'),'source':a.get('source'),'story':clean(a.get('story'))[:9000]})
        if iso(hs[-1].get('published')) and iso(hs[-1]['published'])<W: break
    return items
def google_news(name,cutoff):
    t=get_text('https://news.google.com/rss/search?'+urllib.parse.urlencode({'q':f'"{name}" when:7d','hl':'en-US','gl':'US','ceid':'US:en'}))
    out=[]
    try:
        for it in ET.fromstring(t).iter('item'):
            p=dt.datetime.strptime(it.findtext('pubDate'),'%a, %d %b %Y %H:%M:%S %Z').replace(tzinfo=UTC)
            if p<cutoff: out.append({'published':p.isoformat(),'title':it.findtext('title'),'desc':clean(it.findtext('description'))[:300]})
    except Exception: pass
    return sorted(out,key=lambda x:x['published'])[-40:]
def injuries(sport):
    a,b=PATHS[sport]; j=get_json(f'https://site.api.espn.com/apis/site/v2/sports/{a}/{b}/injuries') or {}
    out={}
    for t in j.get('injuries',[]):
        tid=str(t.get('id')); out[tid]=[f"{x.get('athlete',{}).get('displayName')}: {x.get('status')} ({(x.get('details') or {}).get('type','')} {(x.get('details') or {}).get('detail','')}), updated {x.get('date')}; {clean(x.get('shortComment') or '')[:200]}" for x in t.get('injuries',[]) if not x.get('date') or iso(x['date'].replace('Z',':00Z') if len(x['date'])==17 else x['date'])]
    return out
def team_recent(sport,tid,cutoff):
    a,b=PATHS[sport]; j=get_json(f'https://site.api.espn.com/apis/site/v2/sports/{a}/{b}/teams/{tid}/schedule') or {}
    past=[];nxt=None
    for e in j.get('events',[]):
        st=iso(e.get('date')); c=e['competitions'][0]
        done=c.get('status',{}).get('type',{}).get('completed')
        if done and st and st<cutoff: past.append((st,e))
        elif st and st>cutoff and nxt is None: nxt=(st,e)
    lines=[]
    for st,e in past[-6:]:
        c=e['competitions'][0]; me=next(x for x in c['competitors'] if x['team']['id']==tid); op=next(x for x in c['competitors'] if x['team']['id']!=tid)
        sc=lambda x:(x.get('score') or {}).get('displayValue') if isinstance(x.get('score'),dict) else x.get('score')
        lines.append(f"- {st.astimezone(CT):%b %d} {'vs' if me['homeAway']=='home' else 'at'} {op['team']['displayName']}: {sc(me)}-{sc(op)}")
    box=[]
    for st,e in past[-3:]:
        s=get_json(f'https://site.api.espn.com/apis/site/v2/sports/{a}/{b}/summary?event={e["id"]}') or {}
        for tp in s.get('boxscore',{}).get('players',[]):
            if tp['team']['id']!=tid: continue
            dnp=[f"{x['athlete']['displayName']} ({x.get('reason')})" for st_ in tp.get('statistics',[]) for x in st_.get('athletes',[]) if x.get('didNotPlay')]
            box.append(f"Box score {st.astimezone(CT):%b %d}: did not play: {', '.join(dnp) or 'none listed'}")
    last=past[-1][0] if past else None
    return lines,box,last,nxt

# ---------- deep sources (NBA): fan blogs and team subreddits ----------
BLOGS=json.loads('{"1": "peachtreehoops.com", "2": "celticsblog.com", "17": "netsdaily.com", "30": "atthehive.com", "4": "blogabull.com", "5": "fearthesword.com", "6": "mavsmoneyball.com", "7": "denverstiffs.com", "8": "detroitbadboys.com", "9": "goldenstateofmind.com", "10": "thedreamshake.com", "11": "indycornrows.com", "12": "clipsnation.com", "13": "silverscreenandroll.com", "29": "grizzlybearblues.com", "14": "hothothoops.com", "15": "brewhoop.com", "16": "canishoopus.com", "3": "thebirdwrites.com", "18": "postingandtoasting.com", "25": "welcometoloudcity.com", "19": "orlandopinstripedpost.com", "20": "libertyballers.com", "21": "brightsideofthesun.com", "22": "blazersedge.com", "23": "sactownroyalty.com", "24": "poundingtherock.com", "28": "raptorshq.com", "26": "slcdunk.com", "27": "bulletsforever.com"}')
SUBS={"1":"AtlantaHawks","2":"bostonceltics","17":"GoNets","30":"CharlotteHornets","4":"chicagobulls","5":"clevelandcavs","6":"Mavericks","7":"denvernuggets","8":"DetroitPistons","9":"warriors","10":"rockets","11":"pacers","12":"LAClippers","13":"lakers","29":"memphisgrizzlies","14":"heat","15":"MkeBucks","16":"timberwolves","3":"NOLAPelicans","18":"NYKnicks","25":"Thunder","19":"OrlandoMagic","20":"sixers","21":"suns","22":"ripcity","23":"kings","24":"NBASpurs","28":"torontoraptors","26":"UtahJazz","27":"washingtonwizards"}
import ssl
_ctx=ssl.create_default_context(); _ctx.check_hostname=False; _ctx.verify_mode=ssl.CERT_NONE
def _get(u):
    try: return urllib.request.urlopen(urllib.request.Request(u,headers={'User-Agent':'Mozilla/5.0 big-vin-research'}),timeout=25,context=_ctx).read().decode('utf-8','replace')
    except Exception: return None
def _ld(s):
    for m in re.finditer(r'<script type="application/ld\+json"[^>]*>(.*?)</script>',s or '',re.S):
        try: j=json.loads(m.group(1))
        except Exception: continue
        for x in (j if isinstance(j,list) else j.get('@graph',[j])):
            if isinstance(x,dict) and x.get('datePublished') and x.get('articleBody'): return x
    return None
def blog_articles(tid,cutoff,days=7):
    dom=BLOGS.get(tid); out=[]; W=cutoff-dt.timedelta(days=days)
    if not dom: return out
    urls=[]
    for d in {f'{cutoff.year}/{cutoff.month}',f'{W.year}/{W.month}'}:
        s=_get(f'https://www.{dom}/sitemaps/entries/{d}') or ''
        urls+=[loc for loc,lm in re.findall(r'<loc>([^<]+)</loc><lastmod>([^<]+)</lastmod>',s) if iso(lm) and iso(lm)>=W]
    if urls:
        for u in urls[:80]:
            x=_ld(_get(u))
            if x and W<=iso(x['datePublished'])<cutoff and iso(x.get('dateModified') or x['datePublished'])<cutoff:
                out.append({'published':x['datePublished'],'title':clean(x.get('headline')),'text':clean(x['articleBody'])[:40000],'site':dom})
    else:
        s=_get(f'https://www.{dom}/wp-json/wp/v2/posts?after={W.strftime("%Y-%m-%dT%H:%M:%S")}&per_page=100&_fields=date_gmt,modified_gmt,title,content')
        try:
            for p in json.loads(s or '[]'):
                pub=iso(p['date_gmt']+'Z'); mod=iso(p['modified_gmt']+'Z')
                if W<=pub<cutoff and mod<cutoff: out.append({'published':p['date_gmt']+'Z','title':clean(p['title']['rendered']),'text':clean(p['content']['rendered'])[:40000],'site':dom})
        except Exception: pass
    return sorted(out,key=lambda a:a['published'])
def reddit(tid,cutoff,days=7):
    sub=SUBS.get(tid); out=[]
    if not sub: return out
    W=cutoff-dt.timedelta(days=days)
    j=get_json('https://arctic-shift.photon-reddit.com/api/posts/search?'+urllib.parse.urlencode({'subreddit':sub,'after':W.strftime('%Y-%m-%dT%H:%M:%S'),'before':cutoff.strftime('%Y-%m-%dT%H:%M:%S'),'limit':100,'sort':'desc','fields':'id,created_utc,title,selftext,score,num_comments'})) or {}
    for p in j.get('data') or []:
        if p['created_utc']>=cutoff.timestamp(): continue
        if (p.get('num_comments') or 0)>=150:
            c=get_json('https://arctic-shift.photon-reddit.com/api/comments/search?'+urllib.parse.urlencode({'link_id':p['id'],'limit':100,'fields':'created_utc,body'})) or {}
            p['comments']=[x['body'][:1500] for x in c.get('data') or [] if x['created_utc']<cutoff.timestamp()]
        out.append(p)
    return sorted(out,key=lambda p:p['created_utc'])

# ---------- scoring ----------
SYS=("You are a sharp sports-betting analyst. You read only the dossier provided. Do NOT use outside or remembered knowledge about events after "
     "the information cutoff. Judge whether the news implies the market line is wrong.")
TASK="""
Read the full dossier above. Return ONLY one JSON object, no prose, with this schema:
{"home":{"injury_impact_pts":<points this team is weaker than full strength for THIS game, >=0>,"fatigue":<0-3>,"motivation":<-2 letdown..+2 extra motivated>,"turmoil":<0-3>,"sentiment":<-5..+5, overall tone of this team's news for its chances in THIS game: -5 very negative, 0 neutral, +5 very positive>,"sentiment_confidence":<0-1>,"note":"<=20 words"},
 "away":{same fields},
 "news_fair_home_spread":<your fair home spread after the news, negative = home favored>,
 "line_view":{"side":"home"|"away"|"none","points_off":<how many points the market line is wrong toward that side, >=0>,"confidence":<0-1>},
 "rationale":"one line that quotes the key source text verbatim in double quotes and names where it came from"}
If the news gives no reason to think the market is mispriced, use side "none", points_off 0. Be calibrated: markets are efficient; strong views need concrete new information (injury/rest/turmoil) the line may not reflect."""
def subq(prompt):
    k=os.environ['SUBQ_API_KEY']
    body=json.dumps({'model':MODEL,'messages':[{'role':'system','content':SYS},{'role':'user','content':prompt}],'max_tokens':20000,
                     'reasoning_effort':'low','stream':True,'stream_options':{'include_usage':True}}).encode()
    for k2 in range(6):
        try:
            txt=[];usage={}
            r=urllib.request.Request('https://api.subq.ai/v1/chat/completions',body,{'Authorization':'Bearer '+k,'Content-Type':'application/json'})
            with urllib.request.urlopen(r,timeout=600) as resp:
                for line in resp:
                    line=line.decode().strip()
                    if not line.startswith('data:'): continue
                    d=line[5:].strip()
                    if d=='[DONE]': break
                    j=json.loads(d); usage=j.get('usage') or usage
                    for c in j.get('choices',[]):
                        if c.get('delta',{}).get('content'): txt.append(c['delta']['content'])
            m=re.search(r'\{.*\}',''.join(txt),re.S)
            if m:
                cached=(usage.get('prompt_tokens_details') or {}).get('cached_tokens',0) or 0
                cost=(usage.get('prompt_tokens',0)-cached)*PRICE_IN+cached*PRICE_CACHED+usage.get('completion_tokens',0)*PRICE_OUT
                return json.loads(m.group(0)),usage,cost
        except Exception: pass
        time.sleep(15*(k2+1))
    return None,{},0.0
def sentiment_S(sig):
    f=lambda t:(sig.get(t) or {}).get('sentiment',0)*(sig.get(t) or {}).get('sentiment_confidence',0)
    return round(f('home')-f('away'),3)
def pay(o): return o/100 if o>0 else 100/-o
def grade(side,margin,line,price):
    c=(margin+line)*(1 if side=='home' else -1)
    if c==0: return ('push',0.0)
    return ('win',pay(price or -110)) if c>0 else ('loss',-1.0)
def main():
    args=sys.argv[1:]; sports=['nba','cbb']; maxg=400
    if '--sports' in args: sports=args[args.index('--sports')+1].split(',')
    if '--max-games' in args: maxg=int(args[args.index('--max-games')+1])
    os.makedirs(LEDGER,exist_ok=True); run_at=now(); runid=run_at.strftime('%Y-%m-%dT%H%MZ')
    # 1) grade earlier open rows
    graded=0
    for sport in sports:
        f=os.path.join(LEDGER,f'{sport}.jsonl')
        if not os.path.exists(f): continue
        rows=[json.loads(l) for l in open(f)]; changed=False
        for r in rows:
            if r.get('result') or iso(r['tip'])>run_at-dt.timedelta(hours=4): continue
            a,b=PATHS[sport]; s=get_json(f'https://site.api.espn.com/apis/site/v2/sports/{a}/{b}/summary?event={r["id"]}') or {}
            c=(s.get('header',{}).get('competitions') or [{}])[0]
            if not c.get('status',{}).get('type',{}).get('completed'): continue
            sc={x['homeAway']:num(x.get('score')) for x in c.get('competitors',[])}
            od=core_odds(sport,r['id']) or {}
            margin=sc['home']-sc['away']; r['result']={'home':sc['home'],'away':sc['away'],'close':od.get('close'),'open':od.get('open'),'graded_at':run_at.isoformat()}
            if r.get('bet'):
                b_=r['bet']; side=b_['side']; sg=1 if side=='home' else -1
                out=grade(side,margin,b_['line'],b_['price'])
                r['result'].update({'outcome':out[0],'units':round(out[1],4),
                    'clv_pts':(sg*(b_['line']-od['close'])) if od.get('close') is not None else None})
            changed=True; graded+=1
        if changed:
            with open(f,'w') as fh: fh.writelines(json.dumps(r)+'\n' for r in rows)
    # 2) new paper rows for games that have not started and are not already in the ledger
    news=None; summary={'run':runid,'graded':graded,'new':0,'cost':0.0,'bets':0}
    for sport in sports:
        f=os.path.join(LEDGER,f'{sport}.jsonl'); have={json.loads(l)['id'] for l in open(f)} if os.path.exists(f) else set()
        games=[]
        for d in (run_at.astimezone(CT).date(),run_at.astimezone(CT).date()+dt.timedelta(days=1)):
            games+=[g for g in scoreboard(sport,d) if g['state']=='pre' and g['id'] not in have and iso(g['start'])<run_at+dt.timedelta(hours=30)]
        games=games[:maxg]
        if not games: continue
        if news is None: news=espn_news(run_at)
        inj=injuries(sport) if sport=='nba' else {}
        def work(g):
            od=core_odds(sport,g['id'])
            if not od or od.get('current') is None: return None
            cut=now(); L=[f"GAME: {g['away']['name']} at {g['home']['name']}{' (neutral site)' if g['neutral'] else ''}. Tip: {iso(g['start']).astimezone(CT):%a %b %d %Y %I:%M %p} CT.",
               f"INFORMATION CUTOFF: {cut.astimezone(CT):%a %b %d %Y %I:%M %p} CT.",
               f"MARKET AT CUTOFF: {g['home']['name']} {od['current']:+g} (home price {od['home_price']}, away price {od['away_price']}; opener {od['open']}). Negative = home favored."]
            used={'articles':0,'google':0,'injuries':0,'box':0}
            for side in ('home','away'):
                t=g[side]; lines,box,last,nxt=team_recent(sport,t['id'],cut)
                L.append(f"\n===== {side.upper()} TEAM: {t['name']} ====="); L.append('Recent results:'); L+=lines; L+=box; used['box']+=len(box)
                if last: L.append(f"Days since last game: {(iso(g['start']).astimezone(CT).date()-last.astimezone(CT).date()).days}")
                if nxt: L.append(f"Next game after this one: {nxt[0].astimezone(CT):%b %d}")
                if inj.get(t['id']): L.append('ESPN injury report (current):'); L+=['- '+x for x in inj[t['id']]]; used['injuries']+=len(inj[t['id']])
                gn=google_news(t['name'],cut)
                if gn: L.append('Google News headlines (last 7 days):'); L+=[f"- {x['published'][:16]} {x['title']} :: {x['desc']}" for x in gn]; used['google']+=len(gn)
            if sport=='nba':
                for side in ('home','away'):
                    t=g[side]; arts=blog_articles(t['id'],cut); used['blog']=used.get('blog',0)+len(arts)
                    L.append(f"\n===== FAN BLOG ({side.upper()}: {t['name']}) full articles =====")
                    for a in arts: L.append(f"\n--- {a['title']} | published {a['published']} | {a['site']}\n{a['text']}")
                    ps=reddit(t['id'],cut); used['reddit']=used.get('reddit',0)+len(ps)
                    L.append(f"\n===== TEAM SUBREDDIT ({side.upper()}: {t['name']}) =====")
                    for p in ps:
                        L.append(f"- [{dt.datetime.fromtimestamp(p['created_utc'],UTC).isoformat()}] (score {p.get('score')}, {p.get('num_comments')} comments) {p['title']}"+(f"\n  {(p.get('selftext') or '')[:6000]}" if p.get('selftext') else ''))
                        L+=['    · '+c for c in p.get('comments',[])]
            L.append('\n===== ESPN NEWS ARTICLES (full text) =====')
            for a in sorted([a for a in news if LEAGUE[sport] in a['league'] and (g['home']['id'] in a['teams'] or g['away']['id'] in a['teams'])],key=lambda a:a['published']):
                L.append(f"\n--- [{a['type']}] {a['headline']} | published {a['published']} | {a.get('source') or 'ESPN'}"); L.append(a['story']); used['articles']+=1
            sig,usage,cost=subq('\n'.join(L)+'\n\n'+TASK)
            row={'id':g['id'],'sport':sport,'run':runid,'cutoff':cut.isoformat(),'tip':g['start'],'home':g['home']['name'],'away':g['away']['name'],
                 'neutral':g['neutral'],'market':od,'signal':sig,'S':sentiment_S(sig) if sig else None,'used':used,'chars':len('\n'.join(L)),
                 'model':MODEL,'tokens':usage,'cost_usd':round(cost,6)}
            if sig and abs(row['S'])>=1:
                side='home' if row['S']>0 else 'away'
                row['bet']={'rule':'|S|>=1, sentiment side, line seen at cutoff','side':side,'line':od['current'],'price':od['home_price'] if side=='home' else od['away_price']}
            return row
        with cf.ThreadPoolExecutor(6) as ex, open(f,'a') as fh:
            for r in ex.map(work,games):
                if not r: continue
                fh.write(json.dumps(r)+'\n'); summary['new']+=1; summary['cost']+=r['cost_usd']; summary['bets']+=1 if r.get('bet') else 0
    summary['cost']=round(summary['cost'],4)
    with open(os.path.join(LEDGER,'runs.jsonl'),'a') as fh: fh.write(json.dumps(summary)+'\n')
    print(json.dumps(summary))
if __name__=='__main__': main()
