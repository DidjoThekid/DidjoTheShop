import {neon} from '@neondatabase/serverless';
import crypto from 'node:crypto';
import Stripe from 'stripe';
const E=process.env;
const stripe=E.STRIPE_SECRET_KEY?new Stripe(E.STRIPE_SECRET_KEY):null;
/* ---------- Stockage : base Neon (Postgres) ---------- */
const sql=E.DATABASE_URL?neon(E.DATABASE_URL):null;
const SCHEMA=[
 'CREATE TABLE IF NOT EXISTS kv (name text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())',
 'CREATE TABLE IF NOT EXISTS img (id text PRIMARY KEY, type text NOT NULL, data text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())',
 'CREATE TABLE IF NOT EXISTS audit (id bigserial PRIMARY KEY, t timestamptz NOT NULL DEFAULT now(), actor_id text, actor text, action text NOT NULL, detail text)',
 'CREATE TABLE IF NOT EXISTS backups (id bigserial PRIMARY KEY, t timestamptz NOT NULL DEFAULT now(), kind text, data jsonb NOT NULL)',
 'CREATE TABLE IF NOT EXISTS carts (user_id text PRIMARY KEY, items jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), reminded_at timestamptz)',
 "CREATE TABLE IF NOT EXISTS reviews (id text PRIMARY KEY, product_id text NOT NULL, user_id text NOT NULL, name text, rating int NOT NULL, body text, status text NOT NULL DEFAULT 'pending', created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (product_id, user_id))",
 'CREATE TABLE IF NOT EXISTS notes (id bigserial PRIMARY KEY, kind text NOT NULL, target text NOT NULL, author text, body text NOT NULL, t timestamptz NOT NULL DEFAULT now())',
 'CREATE TABLE IF NOT EXISTS visits (day date NOT NULL, path text NOT NULL, views int NOT NULL DEFAULT 0, uniq int NOT NULL DEFAULT 0, PRIMARY KEY (day, path))',
 "CREATE TABLE IF NOT EXISTS giftcards (code text PRIMARY KEY, amount_cents int NOT NULL, balance_cents int NOT NULL, status text NOT NULL DEFAULT 'active', buyer_id text, buyer_email text, recipient_name text, recipient_email text, message text, order_id text, source text NOT NULL DEFAULT 'purchase', created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz)",
 "CREATE TABLE IF NOT EXISTS giftcard_uses (id bigserial PRIMARY KEY, code text NOT NULL, order_id text NOT NULL, amount_cents int NOT NULL, status text NOT NULL DEFAULT 'reserved', t timestamptz NOT NULL DEFAULT now())",
 "CREATE TABLE IF NOT EXISTS login_fails (key text PRIMARY KEY, n int NOT NULL DEFAULT 0, locked_until timestamptz, updated_at timestamptz NOT NULL DEFAULT now())",
 "CREATE TABLE IF NOT EXISTS newsletter (email text PRIMARY KEY, name text, status text NOT NULL DEFAULT 'pending', token text NOT NULL, source text, created_at timestamptz NOT NULL DEFAULT now(), confirmed_at timestamptz, unsub_at timestamptz)",
 'CREATE INDEX IF NOT EXISTS newsletter_token ON newsletter(token)'
];
let READY=null;
const dbq=async(text,params=[])=>{
  if(!sql)throw new Error('DATABASE_URL manquant dans les variables Vercel (base Neon)');
  if(!READY)READY=SCHEMA.reduce((p,q)=>p.then(()=>sql.query(q)),Promise.resolve()).catch(e=>{READY=null;throw e});
  await READY;return sql.query(text,params);
};
/* Cache mémoire de 15 s pour les données qui changent rarement */
const RC=globalThis.__rc||(globalThis.__rc=new Map()),CN=['maintenance','services','products','settings','flags'];
/* Lecture : une absence renvoie la valeur par défaut, mais une panne de base provoque une erreur (jamais de données vides par erreur) */
const rd=async(n,d)=>{
  const c=CN.includes(n)&&RC.get(n);if(c&&c.t>Date.now()-15000)return c.v;
  const r=await dbq('SELECT value FROM kv WHERE name=$1',[n]);
  if(!r.length)return d;
  let v=r[0].value;if(typeof v==='string'){try{v=JSON.parse(v)}catch{}}
  if(CN.includes(n))RC.set(n,{t:Date.now(),v});return v;
};
const wr=async(n,v)=>{
  await dbq('INSERT INTO kv(name,value) VALUES($1,$2::jsonb) ON CONFLICT (name) DO UPDATE SET value=EXCLUDED.value, updated_at=now()',[n,JSON.stringify(v)]);
  if(CN.includes(n))RC.set(n,{t:Date.now(),v});
};
const sign=s=>crypto.createHmac('sha256',E.SESSION_SECRET).update(s).digest('base64url');
const hash=(pw,salt=crypto.randomBytes(16).toString('hex'))=>salt+':'+crypto.scryptSync(pw,salt,32).toString('hex');
const ok=(pw,h)=>{const a=Buffer.from(hash(pw,h.split(':')[0])),b=Buffer.from(h);return a.length===b.length&&crypto.timingSafeEqual(a,b)};
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const mail=(to,subject,html,attachments)=>fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+E.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({from:E.MAIL_FROM,reply_to:E.MAIL_REPLY_TO,to,subject,html,...(attachments&&attachments.length?{attachments}:{})})}).then(async r=>{if(!r.ok)console.error('Resend',r.status,await r.text());return r.ok}).catch(e=>{console.error('Resend',e);return false});
const uid=()=>crypto.randomBytes(6).toString('hex');
/* ---------- Newsletter ---------- */
const nlHtml=(body,u)=>'<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#142033;max-width:600px">'+body+'<hr style="border:0;border-top:1px solid #e5e7eb;margin:24px 0 12px"><p style="color:#6b7280;font-size:12px">Tu reçois cet e-mail parce que tu t\'es abonné(e) à la newsletter DidjoTheSHOP (contact@teamdtk.fr). <a href="'+u+'">Se désabonner</a></p></div>';
const nlSet=async(email,name,on,source)=>{
  if(on)await dbq("INSERT INTO newsletter(email,name,status,token,source,confirmed_at) VALUES($1,$2,'active',$3,$4,now()) ON CONFLICT (email) DO UPDATE SET status='active', name=COALESCE(NULLIF(EXCLUDED.name,''),newsletter.name), confirmed_at=now(), unsub_at=NULL",[email,String(name||'').slice(0,60),crypto.randomBytes(16).toString('hex'),source]);
  else await dbq("UPDATE newsletter SET status='unsub', unsub_at=now() WHERE email=$1",[email]);
};
const nlOn=async email=>(await dbq("SELECT 1 FROM newsletter WHERE email=$1 AND status='active'",[email])).length>0;
/* Mots de passe : longueur, mélange de caractères, refus des mots de passe courants */
const COMMON_PW=['12345678','123456789','1234567890','password','motdepasse','azertyui','azerty123','qwertyui','qwerty123','11111111','00000000','iloveyou','admin1234','didjotheshop','teamdtk'];
const pwProblem=pw=>{pw=String(pw||'');
  if(pw.length<10)return 'Mot de passe trop court : 10 caractères minimum';
  if(pw.length>200)return 'Mot de passe trop long (200 caractères maximum)';
  const k=[/[a-z]/,/[A-Z]/,/\d/,/[^A-Za-z0-9]/].filter(r=>r.test(pw)).length;
  if(k<3)return 'Mot de passe trop simple : mélange au moins 3 types parmi minuscules, majuscules, chiffres et symboles';
  const n=pw.toLowerCase().replace(/[^a-z0-9]/g,'');
  if(COMMON_PW.some(c=>n.includes(c)))return 'Mot de passe trop courant : choisis-en un plus original';
  return '';
};
/* Limitation des connexions : délai progressif puis verrouillage, par IP et par e-mail (compte existant ou non) */
const lfCheck=async keys=>{const r=await dbq("SELECT COALESCE(MAX(CEIL(EXTRACT(EPOCH FROM (locked_until-now())))),0)::int AS wait FROM login_fails WHERE key=ANY($1::text[]) AND locked_until>now()",[keys]);return r[0]?r[0].wait:0};
const lfFail=async keys=>{for(const k of keys){
  const r=await dbq("INSERT INTO login_fails(key,n,locked_until,updated_at) VALUES($1,1,NULL,now()) ON CONFLICT (key) DO UPDATE SET n=CASE WHEN login_fails.updated_at < now()-interval '1 hour' THEN 1 ELSE login_fails.n+1 END, updated_at=now() RETURNING n",[k]);
  const n=r[0].n,free=k.startsWith('ip:')?20:5;
  if(n>=free)await dbq("UPDATE login_fails SET locked_until=now()+$2::int*interval '1 second' WHERE key=$1",[k,Math.min(3600,30*2**(n-free))]);
}};
const lfOk=async keys=>{await dbq('DELETE FROM login_fails WHERE key=$1',[keys[1]])};

/* ---------- Helpers partagés ---------- */
const TAGS=['p','br','div','span','b','strong','i','em','u','s','strike','h1','h2','h3','ul','ol','li','a','blockquote','hr','font'];
const clean=h=>String(h||'').slice(0,30000).replace(/<(script|style|iframe|object|embed)[\s\S]*?<\/\1>/gi,'').replace(/<!--[\s\S]*?-->/g,'').replace(/<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/gi,(m,sl,t,a)=>{t=t.toLowerCase();if(!TAGS.includes(t))return '';if(sl)return '</'+t+'>';let o='';if(t==='a'){const x=/href\s*=\s*"(https?:\/\/[^"\s]*|mailto:[^"\s]*)"/i.exec(a);if(x)o=' href="'+x[1]+'"'}if(t==='font'){const c=/color\s*=\s*"(#[0-9a-f]{3,8})"/i.exec(a);if(c)o+=' color="'+c[1]+'"';const z=/size\s*=\s*"([1-7])"/i.exec(a);if(z)o+=' size="'+z[1]+'"'}const al=/(?:text-align:\s*|align\s*=\s*"?)(left|center|right|justify)/i.exec(a);if(al)o+=' style="text-align:'+al[1].toLowerCase()+'"';return '<'+t+o+(t==='br'||t==='hr'?'/':'')+'>'});
const text=h=>String(h||'').replace(/<[^>]*>/g,'').trim();
const addr=s=>(String(s||'').match(/[^\s<>&;"',]+@[^\s<>&;"',]+/)||[''])[0];
const collabOf=c=>{
  if(c===undefined)return{skip:1};
  if(!c)return{v:null};
  const v={brand:String(c.brand||'').trim().slice(0,80),logo:String(c.logo||'').trim().slice(0,500),email:String(c.email||'').trim().slice(0,120)};
  if(!v.brand)return{err:'Nom de la marque requis pour une collaboration'};
  if(!/^https:\/\//.test(v.logo))return{err:'Logo de la marque requis pour une collaboration'};
  if(v.email&&!/^\S+@\S+\.\S+$/.test(v.email))return{err:'Adresse mail de la marque invalide'};
  return{v};
};
const PLUS={month:999,year:9999,base:11988};
const pubP=p=>{if(!p)return p;const{sellerId,...r}=p;if(r.collab){const{email,...c}=r.collab;r.collab=c}return r};
/* Limitation de débit (en mémoire, par instance) */
const RLM=globalThis.__rl||(globalThis.__rl=new Map());
const limited=(k,max,win)=>{const n=Date.now(),a=(RLM.get(k)||[]).filter(t=>t>n-win);a.push(n);RLM.set(k,a);if(RLM.size>5000)RLM.clear();return a.length>max};
/* Images : https uniquement, et fichiers réellement des images (JPG/PNG/GIF/WebP, pas de SVG) */
const okU=u=>/^https:\/\/[^\s"'<>]{4,580}$/.test(u);
const IMGK={jpg:x=>x[0]===255&&x[1]===216&&x[2]===255,png:x=>x[0]===137&&x[1]===80&&x[2]===78&&x[3]===71,gif:x=>x.slice(0,3).toString()==='GIF',webp:x=>x.slice(0,4).toString()==='RIFF'&&x.slice(8,12).toString()==='WEBP'};
const IMGM={jpg:'image/jpeg',png:'image/png',gif:'image/gif',webp:'image/webp'};
const upload=async b=>{
  let buf;try{buf=Buffer.from(String(b.data||''),'base64')}catch{buf=Buffer.alloc(0)}
  const k=buf.length&&buf.length<=3.3e6?Object.keys(IMGK).find(k=>IMGK[k](buf)):null;
  if(!k)return[400,{error:'Image invalide : JPG, PNG, GIF ou WebP, 3 Mo maximum'}];
  const id=uid()+uid()+'.'+k;
  await dbq('INSERT INTO img(id,type,data) VALUES($1,$2,$3)',[id,IMGM[k],buf.toString('base64')]);
  return[200,{url:(E.SITE_URL||'https://didjotheshop.teamdtk.fr').replace(/\/$/,'')+'/api/img/'+id}];
};

/* ---------- Options d'article (boutons de texte à cliquer) ---------- */
const optsOf=raw=>{
  if(raw===null||(Array.isArray(raw)&&!raw.length))return{v:[]};
  if(!Array.isArray(raw)||raw.length>3)return{err:"3 groupes d'options maximum"};
  const v=[];
  for(const g of raw){
    const name=String(g&&g.name||'').trim().slice(0,30);
    const choices=[...new Set((Array.isArray(g&&g.choices)?g.choices:[]).map(c=>String(c).trim().slice(0,30)).filter(Boolean))];
    if(!name)return{err:"Chaque groupe d'options a besoin d'un nom (ex : Taille)"};
    if(choices.length<1||choices.length>12)return{err:'« '+name+' » : entre 1 et 12 boutons'};
    if(v.some(x=>x.name.toLowerCase()===name.toLowerCase()))return{err:'Deux groupes ont le même nom'};
    v.push({name,choices,multi:!!g.multi,required:!!g.required});
  }
  return{v};
};
const pickOpts=(p,raw)=>{
  const out=[];raw=raw&&typeof raw==='object'?raw:{};
  for(const g of p.options||[]){
    const r=raw[g.name],sel=[...new Set((Array.isArray(r)?r:(r!=null?[r]:[])).map(String))].filter(v=>g.choices.includes(v));
    if(!g.multi&&sel.length>1)return{err:'« '+p.name+' » : un seul choix possible pour '+g.name};
    if(g.required&&!sel.length)return{err:'« '+p.name+' » : choisis une option ('+g.name+')'};
    if(sel.length)out.push({name:g.name,values:sel});
  }
  return{v:out};
};
const optTxt=i=>(i.opts||[]).map(o=>o.name+' : '+o.values.join(', ')).join(' · ');
const clampLimit=n=>Math.max(40,Math.min(400,parseInt(n,10)||120));

/* ---------- Cartes cadeaux ---------- */
const GA='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const genCode=()=>{const r=crypto.randomBytes(12);let c='';for(const x of r)c+=GA[x%32];return 'DJ-'+c.slice(0,4)+'-'+c.slice(4,8)+'-'+c.slice(8,12)};
const normCode=c=>{const t=String(c||'').toUpperCase().replace(/[^A-Z0-9]/g,'');return /^DJ[A-HJ-NP-Z2-9]{12}$/.test(t)?'DJ-'+t.slice(2,6)+'-'+t.slice(6,10)+'-'+t.slice(10,14):''};
const GC_COLS="code,amount_cents,balance_cents,status,buyer_email,recipient_name,recipient_email,message,order_id,source,created_at::text AS created_at,expires_at::text AS expires_at,(expires_at IS NOT NULL AND expires_at < now()) AS expired";
const gcPub=r=>({code:r.code,amount:r.amount_cents,balance:r.balance_cents,status:r.status,expired:!!r.expired,expires:r.expires_at||'',buyerEmail:r.buyer_email||'',recipientName:r.recipient_name||'',recipientEmail:r.recipient_email||'',message:r.message||'',created:r.created_at,source:r.source});
const GIFT_MONTHS=Math.max(1,parseInt(E.GIFT_VALID_MONTHS,10)||12);
const dfr=d=>d?new Date(String(d).replace(' ','T').replace(/([+-]\d\d)$/,'$1:00')).toLocaleDateString('fr-FR'):'';
const giftMailHtml=(c,o)=>`<div style="font-family:Arial,sans-serif;color:#142033;max-width:560px"><h2 style="margin-bottom:4px">${o.toBuyer?'Ta carte cadeau est prête 🎁':esc((o.buyerName||'Quelqu\'un')+' t\'offre une carte cadeau 🎁')}</h2>${c.recipient_name&&!o.toBuyer?`<p>Pour <b>${esc(c.recipient_name)}</b></p>`:''}<div style="background:#4f46e5;color:#fff;border-radius:14px;padding:22px;text-align:center"><div style="font-size:14px;opacity:.9">Carte cadeau DidjoTheSHOP</div><div style="font-size:34px;font-weight:800;margin:6px 0">${eurc(c.amount_cents)}</div><div style="font-size:13px;opacity:.9">Ton code</div><div style="font-family:monospace;font-size:24px;letter-spacing:2px;background:#fff;color:#142033;border-radius:8px;padding:10px;margin-top:6px">${esc(c.code)}</div></div>${c.message?`<p style="background:#f3f4f6;border-radius:8px;padding:12px;font-style:italic">« ${esc(c.message)} »</p>`:''}<p><b>Comment l'utiliser ?</b><br>Sur <a href="${o.origin}">${o.origin.replace('https://','')}</a>, ajoute tes articles au panier puis choisis <b>« J'ai une carte cadeau »</b> et saisis le code. Le solde restant est conservé pour tes prochains achats.</p><p style="color:#6b7280;font-size:13px">Valable jusqu'au ${dfr(c.expires_at)}.${o.toBuyer?` Tu peux l'imprimer, l'enregistrer en fichier texte ou envoyer le code depuis l'onglet <a href="${o.origin}/#cadeau">Carte cadeau</a>.`:''}</p></div>`;
const giftPrintPage=c=>`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Carte cadeau ${esc(c.code)}</title><style>
@page{size:A4 landscape;margin:8mm}body{margin:0;font-family:Arial,sans-serif;background:#f3f4f6;color:#142033}
.np{text-align:center;padding:14px}.np button{padding:10px 18px;font-size:15px}.np p{color:#6b7280;font-size:13px;margin:6px 0 0}
.sheet{display:flex;justify-content:center;padding:8px}
.card{display:flex;width:281mm;max-width:100%;height:190mm;border:1px dashed #9ca3af;background:#fff;position:relative}
.p{width:50%;box-sizing:border-box;padding:14mm;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center}
.front{background:linear-gradient(135deg,#4f46e5,#7c3aed);color:#fff}.fold{position:absolute;left:50%;top:0;bottom:0;border-left:1px dashed #6b7280}
.brand{font-size:30px;font-weight:800}.big{font-size:64px;font-weight:800;margin:14px 0}.code{font-family:monospace;font-size:28px;letter-spacing:2px;border:2px solid #4f46e5;border-radius:10px;padding:12px 16px;margin:14px 0}
.msg{font-style:italic;max-width:100mm;margin:10px 0}.small{font-size:13px;color:#4b5563;max-width:100mm;line-height:1.5}
@media print{.np{display:none}body{background:#fff}.sheet{padding:0}.card{width:100%;border-color:#bbb}}
</style></head><body><div class="np"><button onclick="print()">🖨️ Imprimer</button><p>Imprime en paysage, découpe si besoin, puis plie en deux sur la ligne en pointillé (texte vers l'extérieur) : la couverture d'un côté, le code de l'autre.</p></div>
<div class="sheet"><div class="card"><div class="p front"><div class="brand">DidjoTheSHOP</div><div style="font-size:22px">Carte cadeau</div><div class="big">${eurc(c.amount_cents)}</div>${c.recipient_name?`<div style="font-size:20px">Pour ${esc(c.recipient_name)}</div>`:''}</div><div class="fold"></div>
<div class="p"><div style="font-size:18px;font-weight:700">🎁 Ton code cadeau</div><div class="code">${esc(c.code)}</div>${c.message?`<div class="msg">« ${esc(c.message)} »</div>`:''}<div class="small">Pour l'utiliser : va sur <b>didjotheshop.teamdtk.fr</b>, remplis ton panier, puis choisis « J'ai une carte cadeau » et saisis le code.<br>Valable jusqu'au <b>${dfr(c.expires_at)}</b>. Le solde restant est conservé.</div></div></div></div></body></html>`;

/* ---------- Journal d'activité ---------- */
const auditAdd=async(id,actor,action,detail)=>{try{await dbq('INSERT INTO audit(actor_id,actor,action,detail) VALUES($1,$2,$3,$4)',[String(id||''),String(actor||'système').slice(0,80),String(action||'').slice(0,80),String(detail||'').slice(0,500)])}catch(e){console.error('audit',e.message)}};
const sumBody=o=>Object.entries(o||{}).filter(([k])=>!['html','data','value','password','code','payload'].includes(k)).map(([k,v])=>k+'='+String(v&&typeof v==='object'?JSON.stringify(v):v).slice(0,60)).join(' ').slice(0,300);
const snapshot=async kind=>{
  const r=await dbq('SELECT name,value FROM kv ORDER BY name');
  const data=Object.fromEntries(r.filter(x=>!String(x.name).startsWith('settle-')).map(x=>[x.name,x.value]));
  await dbq('INSERT INTO backups(kind,data) VALUES($1,$2::jsonb)',[kind,JSON.stringify(data)]);
  await dbq('DELETE FROM backups WHERE id NOT IN (SELECT id FROM backups ORDER BY id DESC LIMIT 14)');
  return Object.keys(data).length;
};

/* ---------- Factures ---------- */
const eurc=c=>(c/100).toFixed(2).replace('.',',')+' €';
const invoiceHtml=(o,users)=>{
  const co=E.COMPANY_NAME||'DidjoTheSHOP';
  const head=[E.COMPANY_ADDRESS,E.COMPANY_SIRET?'SIRET : '+E.COMPANY_SIRET:'',E.COMPANY_VAT?'N° de TVA : '+E.COMPANY_VAT:'','contact@teamdtk.fr'].filter(Boolean).map(esc).join('<br>');
  const note=E.INVOICE_VAT_NOTE||'TVA non applicable, art. 293 B du CGI';
  const u=users.find(x=>x.id===o.userId)||{},b=o.billing||{},ad=b.address||{};
  const bill=[b.name||u.name||'',o.email,ad.line1,ad.line2,[ad.postal_code,ad.city].filter(Boolean).join(' '),ad.country].filter(Boolean).map(esc).join('<br>');
  const td='padding:8px;border-bottom:1px solid #e5e7eb';
  const lines=(o.items||[]).map(i=>{const sh=i.sellerId?((users.find(x=>x.id===i.sellerId)||{}).seller||{}).shop:'';return `<tr><td style="${td}">${esc(i.name)}${i.virtual?' (virtuel)':''}${i.sub?' (abonnement mensuel)':''}${i.opts&&i.opts.length?`<br><small style="color:#6b7280">${esc(optTxt(i))}</small>`:''}${sh?`<br><small style="color:#6b7280">Vendu par ${esc(sh)}</small>`:''}</td><td style="${td};text-align:right">${i.qty}</td><td style="${td};text-align:right">${eurc(i.price)}</td><td style="${td};text-align:right">${eurc(i.price*i.qty)}</td></tr>`}).join('');
  const ship=`<tr><td style="${td}">Livraison${o.relay?' (point relais)':''}</td><td style="${td}"></td><td style="${td}"></td><td style="${td};text-align:right">${o.shipping>0?eurc(o.shipping):(o.plus?'Offerte (Plus)':'Offerte')}</td></tr>`;
  const gcv=(o.gift&&o.gift.applied)||0,paid=o.paidAmount!=null?o.paidAmount:o.total-gcv,disc=Math.max(0,o.total-gcv-paid);
  const payTxt=gcv&&paid===0?'règlement par carte cadeau':gcv?'règlement par carte cadeau et carte bancaire via Stripe':'paiement par carte bancaire via Stripe';
  const dte=d=>new Date(d).toLocaleDateString('fr-FR');
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#142033;max-width:680px;border:1px solid #e5e7eb;border-radius:8px;padding:24px;margin:12px 0">
<table style="width:100%"><tr><td style="vertical-align:top"><b style="font-size:20px">${esc(co)}</b><br><span style="color:#6b7280">${head}</span></td><td style="vertical-align:top;text-align:right"><b style="font-size:18px">FACTURE</b><br>N° ${esc(o.invoice.no)}<br>Date : ${dte(o.invoice.date)}<br>Commande : ${esc(o.id)}</td></tr></table>
<p style="margin:18px 0 4px"><b>Facturé à</b></p><p style="margin:0">${bill}</p>
${o.address?`<p style="margin:12px 0 0;color:#374151"><b>${o.relay?'Livraison en point relais':'Adresse de livraison'}</b><br>${esc(String(o.address).replace(/^POINT RELAIS : /,''))}</p>`:''}
<table style="width:100%;border-collapse:collapse;margin-top:18px"><tr style="background:#f3f4f6"><th style="padding:8px;text-align:left">Désignation</th><th style="padding:8px;text-align:right">Qté</th><th style="padding:8px;text-align:right">Prix unitaire</th><th style="padding:8px;text-align:right">Total</th></tr>${lines}${ship}</table>
${gcv?`<p style="text-align:right;margin:10px 0 0">Carte cadeau (${esc(String(o.gift.code).slice(0,7))}-XXXX-XXXX) : -${eurc(gcv)}</p>`:''}${disc?`<p style="text-align:right;margin:10px 0 0">Remise (code promotionnel) : -${eurc(disc)}</p>`:''}
<p style="text-align:right;font-size:17px;margin:10px 0 0"><b>Total payé : ${eurc(paid)}</b></p>
<p style="color:#6b7280;font-size:12px;margin:16px 0 0">${esc(note)}<br>Facture acquittée le ${dte(o.invoice.date)} : ${payTxt}.</p></div>`;
};
const invoicePage=(o,users)=>`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Facture ${esc(o.invoice.no)}</title><style>body{margin:0;padding:16px;background:#f9fafb;font-family:Arial,sans-serif}@media print{.np{display:none}body{background:#fff;padding:0}}</style></head><body><p class="np" style="text-align:center"><button onclick="print()" style="padding:10px 18px;font-size:15px">🖨️ Imprimer ou enregistrer en PDF</button></p><div style="display:flex;justify-content:center">${invoiceHtml(o,users)}</div></body></html>`;

/* ---------- Facture PDF (sans dépendance) ---------- */
const HW={' ':278,'!':278,'"':355,'#':556,'$':556,'%':889,'&':667,"'":191,'(':333,')':333,'*':389,'+':584,',':278,'-':333,'.':278,'/':278,':':278,';':278,'<':584,'=':584,'>':584,'?':556,'@':1015,A:667,B:667,C:722,D:722,E:667,F:611,G:778,H:722,I:278,J:500,K:667,L:556,M:833,N:722,O:778,P:667,Q:778,R:722,S:667,T:611,U:722,V:667,W:944,X:667,Y:667,Z:611,'[':278,'\\':278,']':278,'^':469,_:556,'`':333,a:556,b:556,c:500,d:556,e:556,f:278,g:556,h:556,i:222,j:222,k:500,l:222,m:833,n:556,o:556,p:556,q:556,r:333,s:500,t:278,u:556,v:500,w:722,x:500,y:500,z:500,'{':334,'|':260,'}':334,'~':584};
const WIN={'€':0x80,'‚':0x82,'ƒ':0x83,'„':0x84,'…':0x85,'†':0x86,'‡':0x87,'ˆ':0x88,'‰':0x89,'Š':0x8A,'‹':0x8B,'Œ':0x8C,'Ž':0x8E,'‘':0x91,'’':0x92,'“':0x93,'”':0x94,'•':0x95,'–':0x96,'—':0x97,'˜':0x98,'™':0x99,'š':0x9A,'›':0x9B,'œ':0x9C,'ž':0x9E,'Ÿ':0x9F};
const pdfEnc=s=>{let o='';for(const ch of String(s).replace(/[\u202f\u00a0]/g,' ').replace(/[\r\n\t]+/g,' ')){const c=ch.codePointAt(0);if(WIN[ch])o+=String.fromCharCode(WIN[ch]);else if(c>=32&&c<=126)o+=ch;else if(c>=0xA1&&c<=0xFF)o+=ch;else if(c===0x20)o+=' ';else o+='?'}return o};
const pdfEsc=s=>s.replace(/[\\()]/g,m=>'\\'+m);
const pdfW=(s,sz,bold)=>{let w=0;for(const ch of String(s).normalize('NFD').replace(/[\u0300-\u036f]/g,'')){w+=/\d/.test(ch)?556:(HW[ch]||(ch==='€'?556:556))}return w*sz/1000*(bold?1.04:1)};
const pdfWrap=(s,max,sz,bold)=>{const out=[];let cur='';for(const w of String(s).split(/\s+/).filter(Boolean)){const t=cur?cur+' '+w:w;if(pdfW(t,sz,bold)<=max||!cur)cur=t;else{out.push(cur);cur=w}}if(cur)out.push(cur);return out.length?out:['']};
const invoicePdf=(o,users)=>{
  const W=595.28,H=841.89,M=48,R=W-M;
  const co=E.COMPANY_NAME||'DidjoTheSHOP';
  const head=[E.COMPANY_ADDRESS,E.COMPANY_SIRET?'SIRET : '+E.COMPANY_SIRET:'',E.COMPANY_VAT?'N° de TVA : '+E.COMPANY_VAT:'','contact@teamdtk.fr'].filter(Boolean);
  const note=E.INVOICE_VAT_NOTE||'TVA non applicable, art. 293 B du CGI';
  const u=users.find(x=>x.id===o.userId)||{},b=o.billing||{},ad=b.address||{};
  const bill=[b.name||u.name||'',o.email,ad.line1,ad.line2,[ad.postal_code,ad.city].filter(Boolean).join(' '),ad.country].filter(Boolean);
  const dte=d=>new Date(d).toLocaleDateString('fr-FR');
  const pages=[];let cur,y;
  const gray='0.42 0.45 0.5 rg',black='0.08 0.13 0.2 rg';
  const newPage=()=>{cur=[black];pages.push(cur);y=H-M};
  const txt=(s,x,yy,sz,bold,right,col)=>{s=String(s);const w=pdfW(s,sz,bold);cur.push(`${col||black} BT /F${bold?2:1} ${sz} Tf ${(right?x-w:x).toFixed(2)} ${yy.toFixed(2)} Td (${pdfEsc(pdfEnc(s))}) Tj ET`)};
  const rule=(yy,col)=>cur.push(`${col||'0.88 0.89 0.91'} RG 0.6 w ${M} ${yy.toFixed(2)} m ${R} ${yy.toFixed(2)} l S`);
  const tableHead=()=>{cur.push(`0.95 0.95 0.96 rg ${M} ${(y-6).toFixed(2)} ${R-M} 20 re f`);txt('Désignation',M+6,y,9,true);txt('Qté',350,y,9,true,true);txt('Prix unitaire',445,y,9,true,true);txt('Total',R-6,y,9,true,true);y-=24};
  newPage();
  txt(co,M,y,18,true);txt('FACTURE',R,y,18,true,true);y-=16;
  let yl=y;head.forEach(l=>{txt(l,M,yl,9,false,false,gray);yl-=12});
  let yr=y;[`N° ${o.invoice.no}`,`Date : ${dte(o.invoice.date)}`,`Commande : ${o.id}`].forEach(l=>{txt(l,R,yr,10,false,true);yr-=14});
  y=Math.min(yl,yr)-14;
  txt('Facturé à',M,y,10,true);if(o.address)txt(o.relay?'Livraison en point relais':'Adresse de livraison',310,y,10,true);y-=14;
  const dl=o.address?pdfWrap(String(o.address).replace(/^POINT RELAIS : /,''),R-310,9,false):[];
  const n=Math.max(bill.length,dl.length);
  for(let i=0;i<n;i++){if(bill[i])txt(bill[i],M,y,9);if(dl[i])txt(dl[i],310,y,9);y-=12}
  y-=14;tableHead();
  const eurp=c=>(c/100).toFixed(2).replace('.',',')+' €';
  const rowsData=(o.items||[]).map(i=>{const sh=i.sellerId?((users.find(x=>x.id===i.sellerId)||{}).seller||{}).shop:'';return{d:i.name+(i.virtual?' (virtuel)':'')+(i.sub?' (abonnement mensuel)':'')+(i.opts&&i.opts.length?' ('+optTxt(i)+')':'')+(sh?' - vendu par '+sh:''),q:String(i.qty),p:eurp(i.price),t:eurp(i.price*i.qty)}});
  rowsData.push({d:'Livraison'+(o.relay?' (point relais)':''),q:'',p:'',t:o.shipping>0?eurp(o.shipping):(o.plus?'Offerte (Plus)':'Offerte')});
  for(const r of rowsData){
    const ls=pdfWrap(r.d,270,9,false),h=ls.length*12+8;
    if(y-h<120){newPage();tableHead()}
    ls.forEach((l,i)=>txt(l,M+6,y-i*12,9));txt(r.q,350,y,9,false,true);txt(r.p,445,y,9,false,true);txt(r.t,R-6,y,9,false,true);
    y-=h-2;rule(y+8);y-=10;
  }
  const gcv=(o.gift&&o.gift.applied)||0,paid=o.paidAmount!=null?o.paidAmount:o.total-gcv,disc=Math.max(0,o.total-gcv-paid);
  const payTxt=gcv&&paid===0?'règlement par carte cadeau':gcv?'règlement par carte cadeau et carte bancaire via Stripe':'paiement par carte bancaire via Stripe';
  if(y<150)newPage();
  y-=4;if(gcv){txt('Carte cadeau ('+String(o.gift.code).slice(0,7)+'-XXXX-XXXX) : -'+eurp(gcv),R-6,y,10,false,true);y-=16}
  if(disc){txt('Remise (code promotionnel) : -'+eurp(disc),R-6,y,10,false,true);y-=16}
  txt('Total payé : '+eurp(paid),R-6,y,13,true,true);y-=30;
  pdfWrap(note,R-M,9,false).forEach(l=>{txt(l,M,y,9,false,false,gray);y-=12});
  txt('Facture acquittée le '+dte(o.invoice.date)+' : '+payTxt+'.',M,y,9,false,false,gray);
  /* assemblage du fichier */
  const parts=[Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n','latin1')],off=[];let len=parts[0].length;
  const push=s=>{const bf=Buffer.isBuffer(s)?s:Buffer.from(s,'latin1');parts.push(bf);len+=bf.length};
  const obj=(n,body)=>{off[n]=len;push(`${n} 0 obj\n${body}\nendobj\n`)};
  const np=pages.length,kids=pages.map((_,i)=>`${5+i*2} 0 R`).join(' ');
  obj(1,'<< /Type /Catalog /Pages 2 0 R >>');
  obj(2,`<< /Type /Pages /Kids [${kids}] /Count ${np} >>`);
  obj(3,'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  obj(4,'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  pages.forEach((c,i)=>{const pn=5+i*2,cn=pn+1,data=Buffer.from(c.join('\n'),'latin1');
    obj(pn,`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${cn} 0 R >>`);
    off[cn]=len;push(`${cn} 0 obj\n<< /Length ${data.length} >>\nstream\n`);push(data);push('\nendstream\nendobj\n')});
  const info=5+np*2;obj(info,`<< /Title (${pdfEsc(pdfEnc('Facture '+o.invoice.no))}) /Producer (DidjoTheSHOP) >>`);
  const xr=len;let t=`xref\n0 ${info+1}\n0000000000 65535 f \n`;for(let i=1;i<=info;i++)t+=String(off[i]).padStart(10,'0')+' 00000 n \n';
  push(t+`trailer\n<< /Size ${info+1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xr}\n%%EOF\n`);
  return Buffer.concat(parts);
};

/* ---------- Services (support, service client…) et boîtes mail Resend ---------- */
const MD=(E.MAIL_DOMAIN||'teamdtk.fr').toLowerCase();
const PERMS={orders:'Commandes : voir, changer le statut, ajouter le suivi',products:'Articles : ajouter, modifier, supprimer, collaborations',contact:'Boîte mail contact (Zoho)',bulkmail:'Envoyer des mails aux clients (onglet Envoi mail)',shipping:'Modifier les frais de livraison'};
const LEGACY=['orders','products','contact','bulkmail','shipping'];
const PERMP={'admin/news-list':'bulkmail','admin/news-send':'bulkmail','admin/product':'products','admin/upload':'products','admin/order':'orders','admin/mail-html':'bulkmail','admin/shipping':'shipping','admin/reviews':'products','admin/review-decide':'products','admin/notes':'orders','admin/note-add':'orders'};
const RESERVED=['www','mail','smtp','imap','pop','api','send','inbound','resend','ftp','admin','shop','autodiscover','didjotheshop','ns1','ns2'];
const DEFSV=[
  {id:'support',name:'Support',sub:'support',alias:'support',perms:['orders','products','contact','bulkmail','shipping'],approveMail:true,approveActions:true}
];
const mbxName=key=>'mbx-'+String(key).replace(/[^a-z0-9]/gi,'-');
const mbxRead=async key=>{const d=await rd(mbxName(key),{in:[],out:[]});d.in=d.in||[];d.out=d.out||[];return d};
const mbxWrite=(key,d)=>wr(mbxName(key),d);
const mbCheck=(S,svcId,local,users,exceptId)=>{
  const s=S.find(x=>x.id===svcId);if(!s)return 'Service introuvable';
  if(!/^[a-z0-9][a-z0-9._-]{1,30}$/.test(local))return 'Adresse invalide : 2 à 31 caractères (lettres minuscules, chiffres, . _ -)';
  if(local===(s.alias||s.sub))return 'Cette adresse est réservée à la boîte partagée du service';
  if(users.some(u=>u.id!==exceptId&&u.service===svcId&&String(u.mailbox||'').toLowerCase()===local))return 'Cette adresse est déjà utilisée';
  return '';
};
const fromName=s=>String(s||'').replace(/<[^>]*>/g,'').replace(/["'\r\n]/g,'').trim().slice(0,80);

/* ---------- Zoho Mail (API officielle, OAuth) ---------- */
const ZDC=E.ZOHO_DC||'eu';
const ZT={t:'',exp:0,acc:E.ZOHO_ACCOUNT_ID||''};
const ztoken=async()=>{
  if(ZT.t&&ZT.exp>Date.now()+6e4)return ZT.t;
  if(!E.ZOHO_CLIENT_ID||!E.ZOHO_CLIENT_SECRET||!E.ZOHO_REFRESH_TOKEN)throw new Error('Zoho non configuré : ajoute ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET et ZOHO_REFRESH_TOKEN dans les variables Vercel');
  const r=await fetch(`https://accounts.zoho.${ZDC}/oauth/v2/token`,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({refresh_token:E.ZOHO_REFRESH_TOKEN,client_id:E.ZOHO_CLIENT_ID,client_secret:E.ZOHO_CLIENT_SECRET,grant_type:'refresh_token'})});
  const j=await r.json().catch(()=>({}));
  if(!j.access_token)throw new Error('Zoho a refusé la connexion ('+(j.error||r.status)+') : vérifie les variables et ZOHO_DC (centre de données)');
  ZT.t=j.access_token;ZT.exp=Date.now()+(j.expires_in||3600)*1000;return ZT.t;
};
const zoho=async(method,p,body,retry=1)=>{
  const t=await ztoken();
  const r=await fetch(`https://mail.zoho.${ZDC}/api/`+p,{method,headers:{Authorization:'Zoho-oauthtoken '+t,'Content-Type':'application/json',Accept:'application/json'},body:body?JSON.stringify(body):undefined});
  if(r.status===401&&retry){ZT.t='';return zoho(method,p,body,0)}
  const j=await r.json().catch(()=>({}));
  if(!r.ok){console.error('Zoho',r.status,JSON.stringify(j));throw new Error('Zoho a répondu une erreur : '+(j.data?.moreInfo||j.data?.errorCode||j.status?.description||r.status))}
  return j;
};
const zacc=async()=>{
  if(!ZT.acc){const j=await zoho('GET','accounts');ZT.acc=String(j.data?.[0]?.accountId||'');if(!ZT.acc)throw new Error('Aucun compte Zoho Mail trouvé')}
  return ZT.acc;
};

const MAIL_START={s:'Maintenance en cours sur DidjoTheSHOP',t:`Bonjour,\nNous vous informons qu'une maintenance est actuellement en cours sur DidjoTheSHOP.\nCette intervention a pour objectif d'améliorer nos services et de garantir une meilleure expérience d'utilisation. Durant cette période, certaines fonctionnalités du site peuvent être temporairement indisponibles.\nNous mettons tout en œuvre pour rétablir l'ensemble des services dans les meilleurs délais.\nNous vous remercions pour votre patience, votre compréhension et votre confiance.\nL'équipe DidjoTheSHOP`};
const MAIL_END={s:'Maintenance terminée – DidjoTheSHOP est de nouveau disponible',t:`Bonjour,\nNous avons le plaisir de vous informer que la maintenance de DidjoTheSHOP est désormais terminée.\nTous nos services sont de nouveau disponibles et vous pouvez dès à présent utiliser le site normalement.\nCette maintenance nous a permis d'améliorer notre plateforme afin de vous offrir une expérience plus fiable, plus sécurisée et plus performante.\nNous vous remercions sincèrement pour votre patience, votre compréhension et votre confiance durant cette intervention.\nSi vous rencontrez la moindre difficulté ou si vous avez une question, notre équipe reste à votre disposition.\nNous vous souhaitons une excellente expérience sur DidjoTheSHOP.\nCordialement,\nL'équipe DidjoTheSHOP\n📧 contact@teamdtk.fr`};
const mailAll=async(to,subject,text)=>{
  const html='<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#142033">'+text.split('\n').filter(l=>l.trim()).map(l=>`<p style="margin:0 0 12px">${esc(l)}</p>`).join('')+'</div>';
  let sent=0;
  for(let i=0;i<to.length;i+=100){
    const r=await fetch('https://api.resend.com/emails/batch',{method:'POST',headers:{Authorization:'Bearer '+E.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify(to.slice(i,i+100).map(e=>({from:E.MAIL_FROM,reply_to:E.MAIL_REPLY_TO,to:[e],subject,html})))});
    if(r.ok)sent+=Math.min(100,to.length-i);else console.error('Resend batch',r.status,await r.text());
    if(i+100<to.length)await new Promise(x=>setTimeout(x,600));
  }
  return sent;
};

const B32='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32enc=buf=>{let bits=0,val=0,out='';for(const x of buf){val=(val<<8)|x;bits+=8;while(bits>=5){out+=B32[(val>>>(bits-5))&31];bits-=5}}if(bits>0)out+=B32[(val<<(5-bits))&31];return out};
const b32dec=s=>{let bits=0,val=0;const out=[];for(const c of String(s).replace(/=+$/,'').toUpperCase()){const i=B32.indexOf(c);if(i<0)continue;val=(val<<5)|i;bits+=5;if(bits>=8){out.push((val>>>(bits-8))&255);bits-=8}}return Buffer.from(out)};
const hotp=(secret,step)=>{const m=Buffer.alloc(8);m.writeBigUInt64BE(BigInt(step));const h=crypto.createHmac('sha1',b32dec(secret)).update(m).digest();const o=h[19]&15;const n=((h[o]&127)<<24)|(h[o+1]<<16)|(h[o+2]<<8)|h[o+3];return String(n%1000000).padStart(6,'0')};
const totpCheck=(secret,code,last=0)=>{if(!/^\d{6}$/.test(code))return 0;const now=Math.floor(Date.now()/3e4);for(let d=-1;d<=1;d++){const st=now+d;if(st>last&&hotp(secret,st)===code)return st}return 0};

/* Actions d'employés qui doivent être validées par l'admin principal */
const EMP_OK=['admin/news-list','admin/news-send','admin/data','admin/upload','admin/requests','admin/mail/','admin/mbx/','admin/product','admin/mail-html','admin/order','admin/shipping','admin/reviews','admin/review-decide','admin/notes','admin/note-add'];
const precheck=(p,b)=>{
  if(p==='admin/news-send'&&(!String(b.subject||'').trim()||!text(clean(b.html))))return 'Objet et message requis';
  if(p==='admin/product'&&!b.del){if(!String(b.name||'').trim()||!(Number(b.price)>0))return 'Nom et prix requis';const c=collabOf(b.collab);if(c.err)return c.err;if(b.options!==undefined){const oo=optsOf(b.options);if(oo.err)return oo.err}}
  if(p==='admin/mail-html'&&(!String(b.subject||'').trim()||!text(clean(b.html))))return 'Objet et message requis';
  if(p==='admin/mail/send'&&(!addr(b.to)||!String(b.subject||'').trim()||!text(clean(b.html))))return 'Destinataire, objet et message requis';
  if(p==='admin/mail/delete'&&!(/^\d+$/.test(String(b.folder))&&/^\d+$/.test(String(b.id))))return 'Message invalide';
  if(p==='admin/review-decide'&&!['approved','rejected'].includes(b.status))return 'Statut invalide';
  if(p==='admin/mbx/send'&&(!addr(b.to)||!String(b.subject||'').trim()||!text(clean(b.html))))return 'Destinataire, objet et message requis';
  return '';
};
const labelOf=(p,b,nm)=>({
  'admin/news-send':`Envoi de la newsletter : ${String(b.subject||'').slice(0,80)}${b.test?' (test)':''}`,
  'admin/product':b.del?`Suppression de l'article « ${nm||b.id} »`:b.id?`Modification de l'article « ${String(b.name||nm||'').slice(0,60)} »`:`Ajout de l'article « ${String(b.name||'').slice(0,60)} »`,
  'admin/mail-html':`Envoi d'un mail à ${b.other||(b.to==='all'||!b.to?'tous les clients':b.to)} : ${String(b.subject||'').slice(0,80)}`,
  'admin/mail/send':`Mail (boîte Zoho) à ${addr(b.to)} : ${String(b.subject||'').slice(0,80)}`,
  'admin/mail/delete':'Suppression d\'un mail de la boîte Zoho',
  'admin/order':`Commande ${b.id} → ${b.status}${b.tracking?' (suivi '+String(b.tracking).slice(0,40)+')':''}`,
  'admin/shipping':`Frais de livraison → ${b.shipping} €`,
  'admin/review-decide':`Avis ${b.status==='approved'?'accepté':'refusé'} (${String(b.id||'').slice(0,12)})`,
  'admin/mbx/send':`Mail depuis une boîte du service à ${addr(b.to)} : ${String(b.subject||'').slice(0,80)}`
}[p]||p);

export default async function h(req,res){try{return await main(req,res)}catch(e){console.error(e);return res.status(500).json({error:req._st?'Erreur serveur : '+e.message:'Erreur serveur, réessaie plus tard'})}}
async function main(req,res){
  const path=new URL(req.url,'http://x').pathname.replace(/^\/api\//,'').replace(/\/$/,'');
  const qs=new URL(req.url,'http://x').searchParams;
  if(path.startsWith('img/')){
    const id=path.slice(4);
    if(!/^[a-f0-9]{24}\.(jpg|png|gif|webp)$/.test(id))return res.status(404).end();
    const r=await dbq('SELECT type,data FROM img WHERE id=$1',[id]);
    if(!r.length)return res.status(404).end();
    res.setHeader('Content-Type',r[0].type);res.setHeader('Cache-Control','public, max-age=31536000, immutable');res.setHeader('X-Content-Type-Options','nosniff');
    return res.status(200).end(Buffer.from(r[0].data,'base64'));
  }
  const b=req.body||{};
  const send=(c,o)=>{
    if(c<400&&req.method==='POST'&&path.startsWith('admin/')&&user&&path!=='admin/upload')return auditAdd(user.id,user.name,path,req._aud||sumBody(b)).then(()=>res.status(c).json(o));
    return res.status(c).json(o);
  };
  const SITE=(E.SITE_URL||'https://didjotheshop.teamdtk.fr').replace(/\/$/,''),origin=SITE,host=req.headers['x-forwarded-host']||req.headers.host;
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
  if(req.method!=='GET'&&req.method!=='HEAD'){const o=req.headers.origin;if(o){let same=false;try{same=new URL(o).host===host}catch{}if(!same)return send(403,{error:'Origine refusée'})}}
  const setCk=(v,age)=>res.setHeader('Set-Cookie',`s=${v};HttpOnly;Secure;SameSite=Lax;Path=/;Max-Age=${age}`);
  const users=await rd('users',[]);
  let user=null;const ck=(req.headers.cookie||'').match(/s=([^;]+)/)?.[1];
  if(ck){const[p,g]=ck.split('.');if(g&&g===sign(p)){try{const t=JSON.parse(Buffer.from(p,'base64url'));if(t.exp>Date.now())user=users.find(u=>u.id===t.id&&!u.banned&&(t.v||0)===(u.sv||0))||null}catch{}}}
  const admin=!!user&&user.email===(E.ADMIN_EMAIL||'').toLowerCase();
  const emp=!!user&&!admin&&!!user.employee,staff=admin||emp;req._st=staff;
  const ip=String(req.headers['x-real-ip']||(req.headers['x-forwarded-for']||'').split(',')[0]||'?').trim();
  const RLR={login:[15,6e5],register:[5,36e5],verify:[20,6e5],'set-password':[10,6e5],'email/change':[5,36e5],order:[30,6e5],'cart/save':[60,6e5],'review/add':[10,36e5],'giftcard/check':[10,6e5],'giftcard/buy':[10,36e5],'giftcard/send':[5,36e5],'newsletter/subscribe':[5,36e5],'newsletter/set':[20,36e5]};
  if(RLR[path]&&limited(path+'|'+ip,RLR[path][0],RLR[path][1]))return send(429,{error:'Trop de requêtes : réessaie dans quelques minutes'});
  const start=u=>{const age=(u.email===(E.ADMIN_EMAIL||'').toLowerCase()||u.employee)?43200:2592000;const p=Buffer.from(JSON.stringify({id:u.id,exp:Date.now()+age*1000,v:u.sv||0})).toString('base64url');setCk(p+'.'+sign(p),age)};
  const pub=u=>({tour:!!u.newcomer&&!u.tourDone,needs2fa:(u.email===(E.ADMIN_EMAIL||'').toLowerCase()||!!u.employee)&&!u.totp,name:u.name,email:u.email,admin:u.email===(E.ADMIN_EMAIL||'').toLowerCase(),totp:!!u.totp,address:u.address||'',employee:!!u.employee,unsubscribed:!!u.unsubscribed,seller:u.seller?{status:u.seller.status,shop:u.seller.shop}:null});
  const issue=async u=>{
    if(u.code&&u.code.sent>Date.now()-3e4)return send(429,{error:'Attends 30 secondes avant de redemander un code'});
    const c=String(crypto.randomInt(0,1e6)).padStart(6,'0');
    u.code={h:sign('c'+u.id+c),exp:Date.now()+6e5,tries:0,sent:Date.now()};await wr('users',users);
    const sent=await mail(u.email,'Ton code de connexion DidjoTheSHOP',`<p>Ton code : <b style="font-size:20px;letter-spacing:3px">${c}</b></p><p>Il est valable 10 minutes. Si ce n'est pas toi, ignore ce mail.</p>`);
    return sent?send(200,{step:'code',email:u.email,method:'mail'}):send(502,{error:"Impossible d'envoyer le code, réessaie plus tard"});
  };
  /* Mail de bienvenue (une seule fois, à la première connexion d'un nouveau client) */
  const welcome=async u=>{
    if(u.nlOptin){delete u.nlOptin;await wr('users',users);await nlSet(u.email,u.name,true,'inscription')}
    if(!u.newcomer||u.welcomed)return;
    u.welcomed=true;await wr('users',users);
    await mail(u.email,'Bienvenue chez DidjoTheSHOP !',`<div style="font-family:Arial,sans-serif;color:#142033;max-width:560px"><h2>Bienvenue ${esc(u.name)} 👋</h2><p>Ton compte est prêt. Voici comment profiter du site en une minute :</p><ol style="line-height:1.7"><li><b>La boutique</b> : parcours les articles sur l'accueil. Les collaborations sont en haut et la barre de recherche t'aide à trouver un article.</li><li><b>Les fiches article</b> : photos, description, avis clients et options à choisir (taille, couleur…).</li><li><b>Le panier</b> : ajuste les quantités, renseigne ton adresse, puis « Commander et payer ». Le paiement est sécurisé par Stripe et tu peux y saisir un code promo.</li><li><b>DidjoTheSHOP Plus</b> : 9,99 € par mois ou 99,99 € par an pour la livraison offerte et plus rapide en point relais.</li><li><b>Ton compte</b> : suis tes commandes, télécharge tes factures en PDF, gère tes informations et active l'authentification en 2 étapes.</li></ol><p><a href="${origin}">Ouvrir la boutique</a></p><p style="color:#6b7280;font-size:13px">Une question ? Écris-nous à contact@teamdtk.fr.</p></div>`);
  };
  const stripeCustomer=async u=>{if(!u.stripeId){const c=await stripe.customers.create({email:u.email,name:u.name,metadata:{userId:u.id}});u.stripeId=c.id;await wr('users',users)}return u.stripeId};
  /* Facture : numéro continu (FA-année-00001), envoyée une seule fois par mail au paiement */
  /* Paiement confirmé : une seule fois même si le client ET le webhook Stripe arrivent en même temps */
  const settle=async(oid,s)=>{
    const claim=await dbq("INSERT INTO kv(name,value) VALUES($1,'{}'::jsonb) ON CONFLICT (name) DO UPDATE SET value=EXCLUDED.value, updated_at=now() WHERE kv.updated_at < now() - interval '2 minutes' RETURNING name",['settle-'+oid]);
    if(!claim.length)return false;
    const orders=await rd('orders',[]),o=orders.find(x=>x.id===oid);
    if(!o||o.paid)return false;
    o.paid=true;o.paidAmount=s.amount_total;o.status='En préparation';
    const cd=s.customer_details||{},ca=cd.address||null;
    o.billing={name:String(cd.name||'').slice(0,120),address:ca?{line1:String(ca.line1||'').slice(0,120),line2:String(ca.line2||'').slice(0,120),postal_code:String(ca.postal_code||'').slice(0,20),city:String(ca.city||'').slice(0,80),country:String(ca.country||'').slice(0,40)}:null};
    await payout(o).catch(e=>console.error('Payout',e.message));
    try{const ps=await rd('products',[]);let ch=false;for(const i of o.items||[]){const p=ps.find(x=>x.id===i.id);if(p&&p.stock!=null){p.stock=Math.max(0,p.stock-i.qty);ch=true}}if(ch)await wr('products',ps)}catch(e){console.error('Stock',e.message)}
    await dbq('DELETE FROM carts WHERE user_id=$1',[o.userId]).catch(()=>{});
    await dbq("UPDATE giftcard_uses SET status='used' WHERE order_id=$1 AND status='reserved'",[o.id]).catch(()=>{});
    if(o.giftcard)await issueGift(o,orders);else await sendInvoice(o,orders);
    return true;
  };
  const giftGet=async code=>(await dbq('SELECT '+GC_COLS+' FROM giftcards WHERE code=$1',[code]))[0]||null;
  const giftUsable=g=>!!g&&g.status==='active'&&!g.expired&&g.balance_cents>0;
  /* Réservation immédiate et atomique du solde : une carte ne peut jamais être dépensée deux fois */
  const giftReserve=async(rawCode,total,oid)=>{
    const code=normCode(rawCode);if(!code)return{err:'Code de carte cadeau invalide'};
    const g=await giftGet(code);if(!giftUsable(g))return{err:'Carte cadeau invalide, expirée ou déjà utilisée'};
    let applied=Math.min(total,g.balance_cents);
    if(total-applied>0&&total-applied<50)applied=Math.max(0,total-50);
    if(applied<=0)return{err:'Le montant de la commande est trop faible pour utiliser la carte cadeau'};
    const r=await dbq("UPDATE giftcards SET balance_cents=balance_cents-$2::int WHERE code=$1 AND status='active' AND balance_cents>=$2::int AND (expires_at IS NULL OR expires_at > now()) RETURNING balance_cents",[code,applied]);
    if(!r.length)return{err:'Le solde de la carte a changé : réessaie'};
    await dbq('INSERT INTO giftcard_uses(code,order_id,amount_cents) VALUES($1,$2,$3::int)',[code,oid,applied]);
    return{code,applied};
  };
  const giftRelease=async oid=>{for(const x of await dbq("SELECT id,code,amount_cents FROM giftcard_uses WHERE order_id=$1 AND status='reserved'",[oid])){await dbq("UPDATE giftcard_uses SET status='released' WHERE id=$1::bigint",[String(x.id)]);await dbq('UPDATE giftcards SET balance_cents=balance_cents+$2::int WHERE code=$1',[x.code,x.amount_cents])}};
  const issueGift=async(o,orders)=>{
    const g=o.giftcard;let code='';
    for(let k=0;k<6&&!code;k++){const c=genCode();const r=await dbq("INSERT INTO giftcards(code,amount_cents,balance_cents,buyer_id,buyer_email,recipient_name,recipient_email,message,order_id,source,expires_at) VALUES($1,$2::int,$2::int,$3,$4,$5,$6,$7,$8,'purchase', now() + $9::int * interval '1 month') ON CONFLICT (code) DO NOTHING RETURNING code",[c,o.total,o.userId,o.email,g.recipientName||'',g.recipientEmail||'',g.message||'',o.id,GIFT_MONTHS]);if(r.length)code=c}
    if(!code)throw new Error('Génération du code impossible');
    g.code=code;o.status='Livré';o.archived=true;await wr('orders',orders);
    const buyer=users.find(u=>u.id===o.userId)||{},card=await giftGet(code);
    await mail(o.email,`Ta carte cadeau DidjoTheSHOP de ${eurc(o.total)} 🎁`,giftMailHtml(card,{buyerName:buyer.name,toBuyer:true,origin}));
    if(g.recipientEmail)await mail(g.recipientEmail,`${buyer.name||'Quelqu\'un'} t'offre une carte cadeau DidjoTheSHOP 🎁`,giftMailHtml(card,{buyerName:buyer.name,toBuyer:false,origin}));
  };
  const cancelUnpaid=async(o,orders)=>{
    if(o.paid)return 'paid';
    if(o.sessionId&&stripe){
      try{
        const s=await stripe.checkout.sessions.retrieve(o.sessionId);
        if(s.payment_status==='paid'){await settle(o.id,s);return 'paid'}
        if(s.status==='open')await stripe.checkout.sessions.expire(o.sessionId);
      }catch(e){console.error('Annulation',e.message);return 'error'}
    }
    await giftRelease(o.id);
    o.status='Annulée';o.archived=true;delete o.gift;delete o.due;
    await wr('orders',orders);return 'ok';
  };
  const sendInvoice=async(o,orders,again)=>{
    if(!o.invoice){const y=new Date().getFullYear(),c=await rd('invoice-counter',{year:y,n:0});if(c.year!==y){c.year=y;c.n=0}c.n++;await wr('invoice-counter',c);o.invoice={no:`FA-${y}-${String(c.n).padStart(5,'0')}`,date:Date.now()}}
    let sent=false;
    try{const name=(users.find(u=>u.id===o.userId)||{}).name||'';
      let att;try{att=[{filename:`Facture-${o.invoice.no}.pdf`,content:invoicePdf(o,users).toString('base64')}]}catch(e){console.error('PDF',e.message)}
      sent=await mail(o.email,`Ta facture ${o.invoice.no} (commande ${o.id})`,`<div style="font-family:Arial,sans-serif;color:#142033"><p>Bonjour ${esc(name)}, merci pour ton paiement ! Voici ta facture${again?' (renvoyée à ta demande)':''}. Tu la trouves aussi en PDF en pièce jointe.</p>${invoiceHtml(o,users)}<p style="color:#6b7280;font-size:13px">Tu peux aussi la retrouver à tout moment dans ton compte : <a href="${origin}/#compte">Mon compte, Mes commandes</a>.</p></div>`,att)}
    catch(e){console.error('Facture',e.message)}
    o.invoiceSent=!!sent;await wr('orders',orders);return sent;
  };
  /* Abonnement DidjoTheSHOP Plus : statut lu chez Stripe (mis en cache 5 min) */
  const plusRefresh=async(u,force)=>{
    if(!stripe||!u.stripeId)return false;
    if(!force&&u.plus&&u.plus.chk>Date.now()-3e5)return !!u.plus.active;
    let act=null;
    try{const l=await stripe.subscriptions.list({customer:u.stripeId,status:'all',limit:20});act=l.data.find(s=>s.metadata&&s.metadata.kind==='plus'&&['active','trialing'].includes(s.status))}
    catch(e){console.error('Plus',e.message);return !!(u.plus&&u.plus.active)}
    const it=act&&act.items&&act.items.data[0];
    u.plus={active:!!act,interval:it?it.price.recurring.interval:'',until:act?((it&&it.current_period_end)||act.current_period_end||0)*1000:0,cancel:!!(act&&act.cancel_at_period_end),chk:Date.now()};
    await wr('users',users);return u.plus.active;
  };
  const checkout=async(o,orders)=>{
    const mode=o.items.some(i=>i.sub)?'subscription':'payment';
    const line_items=o.items.map(i=>({quantity:i.qty,price_data:{currency:'eur',unit_amount:i.price,product_data:{name:(i.virtual?i.name+' (virtuel, non remboursable)':i.name)+(i.opts&&i.opts.length?' ('+optTxt(i)+')':'')},...(i.sub?{recurring:{interval:'month'}}:{})}}));
    if(o.shipping>0)line_items.push({quantity:1,price_data:{currency:'eur',unit_amount:o.shipping,product_data:{name:'Livraison'}}});
    const params={ui_mode:'hosted_page',mode,customer:await stripeCustomer(user),client_reference_id:o.id,metadata:{orderId:o.id},line_items,success_url:origin+'/?session_id={CHECKOUT_SESSION_ID}&o='+o.id+'#'+(o.giftcard?'cadeau':'compte'),cancel_url:origin+'/#'+(o.giftcard?'cadeau':'compte'),billing_address_collection:'required',phone_number_collection:{enabled:false},automatic_tax:{enabled:false},allow_promotion_codes:true,name_collection:{individual:{enabled:true,optional:true},business:{enabled:true,optional:true}},saved_payment_method_options:{payment_method_save:'enabled'},integration_identifier:'hosted_web_0001',origin_context:'web'};
    if(o.giftcard)params.allow_promotion_codes=false;
    if(o.gift&&o.gift.applied>0){const cp=await stripe.coupons.create({amount_off:o.gift.applied,currency:'eur',duration:'once',name:'Carte cadeau',max_redemptions:1});params.discounts=[{coupon:cp.id}];delete params.allow_promotion_codes}
    if(mode==='payment')params.submit_type='auto';else params.payment_method_collection='always';
    const s=await stripe.checkout.sessions.create(params);
    o.sessionId=s.id;await wr('orders',orders);return s.url;
  };
  const payout=async o=>{
    const pct=Number(E.COMMISSION_PCT||10),by={};
    for(const i of o.items)if(i.sellerId&&!i.sub)by[i.sellerId]=(by[i.sellerId]||0)+i.price*i.qty;
    if(!o.sessionId||!Object.keys(by).length){o.transferred=true;return}
    const s=await stripe.checkout.sessions.retrieve(o.sessionId),pi=await stripe.paymentIntents.retrieve(s.payment_intent);let all=true;
    for(const[sid,amt]of Object.entries(by)){const u=users.find(x=>x.id===sid),net=Math.floor(amt*(100-pct)/100);if(!u||!u.seller||!u.seller.stripeId||net<=0)continue;
      try{await stripe.transfers.create({amount:net,currency:'eur',destination:u.seller.stripeId,transfer_group:o.id,source_transaction:pi.latest_charge,metadata:{orderId:o.id,sellerId:sid}},{idempotencyKey:'tr-'+o.id+'-'+sid})}catch(e){all=false;console.error('Transfert',e.message)}}
    if(all)o.transferred=true;
  };

  /* Envoi de la newsletter : un mail par abonné, avec lien et en-têtes de désinscription en un clic */
  const nlSend=async(rows,subject,body)=>{let sent=0;
    for(let i=0;i<rows.length;i+=100){
      const chunk=rows.slice(i,i+100);
      const r=await fetch('https://api.resend.com/emails/batch',{method:'POST',headers:{Authorization:'Bearer '+E.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify(chunk.map(s=>{const u=origin+'/api/newsletter/unsub?t='+s.token;return{from:E.MAIL_FROM,reply_to:E.MAIL_REPLY_TO,to:[s.email],subject,html:nlHtml(body,u),headers:{'List-Unsubscribe':'<'+u+'>','List-Unsubscribe-Post':'List-Unsubscribe=One-Click'}}}))});
      if(r.ok)sent+=chunk.length;else console.error('Resend newsletter',r.status,await r.text());
      if(i+100<rows.length)await new Promise(x=>setTimeout(x,600));
    }
    return sent;
  };
  /* Newsletter automatique : mail des nouveaux articles */
  const nlDigest=(fresh,intro)=>{
    const cards=fresh.slice(0,12).map(p=>`<div style="border:1px solid #e5e7eb;border-radius:12px;padding:12px;margin:12px 0">${/^https:/.test(p.image||'')?`<img src="${esc(p.image)}" alt="" style="max-width:100%;border-radius:8px">`:''}<h3 style="margin:8px 0 4px">${esc(p.name)}</h3><p style="margin:0 0 8px;color:#374151">${esc(String(p.desc||'').slice(0,160))}${String(p.desc||'').length>160?'…':''}</p><p style="margin:0 0 8px"><b>${eurc(p.price)}${p.sub?' / mois':''}</b></p><a href="${origin}/p/${p.id}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Découvrir</a></div>`).join('');
    return `<h2 style="margin:0 0 8px">Les nouveautés DidjoTheSHOP</h2>${intro?`<p>${esc(intro).replace(/\n/g,'<br>')}</p>`:''}${cards}`;
  };
  /* Actions sensibles : l'admin les exécute, un employé les soumet à validation */
  const GATED={
    'admin/product':async b=>{
      let ps=await rd('products',[]);
      if(b.del)ps=ps.filter(p=>p.id!==b.id);
      else{const old=ps.find(x=>x.id===b.id)||{};
        const imgs=Array.isArray(b.images)?b.images.map(String).filter(okU).slice(0,10):(old.images||[]);
        const c=collabOf(b.collab);if(c.err)return[400,{error:c.err}];
        const p={...old,id:b.id||uid(),name:String(b.name||'').slice(0,80),desc:String(b.desc||'').slice(0,2000),price:Math.round(Number(b.price)*100)||0,image:imgs[0]||(okU(String(b.image||old.image||''))?String(b.image||old.image||''):''),images:imgs,sub:!!b.sub,virtual:b.virtual===undefined?!!old.virtual:!!b.virtual};
        if(!c.skip){if(c.v)p.collab=c.v;else delete p.collab}
        if(b.options!==undefined){const oo=optsOf(b.options);if(oo.err)return[400,{error:oo.err}];if(oo.v.length)p.options=oo.v;else delete p.options}
        if(b.stock!==undefined)p.stock=(b.stock===null||b.stock==='')?null:Math.max(0,Math.min(99999,parseInt(b.stock,10)||0));
        if(!p.name||p.price<=0)return[400,{error:'Nom et prix requis'}];
        const i=ps.findIndex(x=>x.id===p.id);i<0?ps.push(p):ps[i]=p;b.id=p.id}
      await wr('products',ps);return[200,{id:b.id}];
    },
    'admin/mail-html':async b=>{
      const subject=String(b.subject||'').trim().slice(0,150),body=clean(b.html);
      if(!subject||!text(body))return[400,{error:'Objet et message requis'}];
      const one=String(b.other||'').trim().toLowerCase()||(b.to==='all'?'':String(b.to||'').trim().toLowerCase());
      const eligible=users.filter(u=>!u.banned&&!u.unsubscribed);
      const to=one?[one]:eligible.map(u=>u.email).slice(0,100);
      if(!to.length||to.some(e=>!/^\S+@\S+\.\S+$/.test(e)))return[400,{error:'Destinataire invalide'}];
      const html='<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#142033">'+body+'</div>';
      const r=await fetch('https://api.resend.com/emails/batch',{method:'POST',headers:{Authorization:'Bearer '+E.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify(to.map(e=>({from:E.MAIL_FROM,reply_to:E.MAIL_REPLY_TO,to:[e],subject,html})))});
      if(!r.ok)return[502,{error:"Resend a refusé l'envoi : vérifie la clé API et le domaine"}];
      return[200,{sent:to.length}];
    },
    'admin/order':async b=>{
      const orders=await rd('orders',[]),o=orders.find(x=>x.id===b.id);if(!o)return[404,{error:'Commande introuvable'}];
      if(!o.paid)return[400,{error:'Commande non payée : elle ne peut pas être traitée'}];
      const changed=o.status!==b.status||o.tracking!==b.tracking;o.status=b.status;o.tracking=String(b.tracking||'').slice(0,80);o.archived=o.status==='Livré';await wr('orders',orders);
      if(changed&&['Expédié','En cours de livraison','Livré'].includes(o.status))await mail(o.email,`Commande ${o.id} : ${o.status}`,`<p>Ta commande <b>${o.id}</b> est maintenant : <b>${esc(o.status)}</b>.</p>${o.tracking?`<p>Code de suivi : <b>${esc(o.tracking)}</b></p>`:''}`);
      return[200,{}];
    },
    'admin/news-send':async b=>{
      const subject=String(b.subject||'').trim().slice(0,150),body=clean(b.html);
      if(!subject||!text(body))return[400,{error:'Objet et message requis'}];
      if(b.test){const to=String(E.ADMIN_EMAIL||'').toLowerCase();if(!to)return[400,{error:'ADMIN_EMAIL manquant dans Vercel'}];const n=await nlSend([{email:to,token:'0'.repeat(32)}],'[TEST] '+subject,body);return n?[200,{sent:n,test:true}]:[502,{error:"Resend a refusé l'envoi : vérifie la clé API et le domaine"}]}
      const rows=await dbq("SELECT email,token FROM newsletter WHERE status='active' ORDER BY created_at LIMIT 1000");
      if(!rows.length)return[400,{error:"Aucun abonné à qui envoyer pour le moment"}];
      const sent=await nlSend(rows,subject,body);
      const h=await rd('newsletters',[]);h.unshift({id:uid(),subject,date:Date.now(),sent,total:rows.length});await wr('newsletters',h.slice(0,30));
      if(!sent)return[502,{error:"Resend a refusé l'envoi : vérifie la clé API et le domaine"}];
      return[200,{sent,total:rows.length}];
    },
    'admin/shipping':async b=>{await wr('settings',{shipping:Math.max(0,Math.round(Number(b.shipping)*100)||0)});return[200,{}]},
    'admin/mail/send':async b=>{
      const to=addr(b.to),subject=String(b.subject||'').trim().slice(0,200),html=clean(b.html);
      if(!to||!subject||!text(html))return[400,{error:'Destinataire, objet et message requis'}];
      const a=await zacc();
      const body={fromAddress:E.ZOHO_FROM||'contact@teamdtk.fr',toAddress:to,subject,content:'<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5">'+html+'</div>',mailFormat:'html'};
      const rid=b.replyTo&&/^\d+$/.test(String(b.replyTo.id))?String(b.replyTo.id):'';
      if(rid){try{await zoho('POST',`accounts/${a}/messages/${rid}`,{...body,action:'reply'});return[200,{sent:true}]}catch(e){console.error('Zoho reply -> envoi simple',e.message)}}
      await zoho('POST',`accounts/${a}/messages`,body);
      return[200,{sent:true}];
    },
    'admin/mbx/send':async(b,ctx)=>{
      const u=ctx&&ctx.by;if(!u)return[403,{error:'Compte introuvable'}];
      const bx=await boxOf(u,String(b.box||'me'));if(!bx)return[403,{error:'Boîte mail inaccessible'}];
      const to=addr(b.to),subject=String(b.subject||'').trim().slice(0,200),html=clean(b.html);
      if(!to||!subject||!text(html))return[400,{error:'Destinataire, objet et message requis'}];
      const dat=await mbxRead(bx.key),rid=b.replyTo&&b.replyTo.id?String(b.replyTo.id):'';
      const orig=rid?dat.in.find(m=>m.id===rid):null,mid=orig&&orig.mid?String(orig.mid).slice(0,200):'';
      const body='<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#142033">'+html+'</div>';
      const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+E.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({from:bx.disp.replace(/[<>"\r\n]/g,'')+' <'+bx.address+'>',to:[to],reply_to:bx.address,subject,html:body,...(mid?{headers:{'In-Reply-To':mid,'References':mid}}:{})})});
      const j=await r.json().catch(()=>({}));
      if(!r.ok){console.error('Resend mbx',r.status,JSON.stringify(j));return[502,{error:"Resend a refusé l'envoi : "+(j.message||r.status)+" (le sous-domaine du service doit être vérifié dans Resend)"}]}
      if(orig)orig.ticket={...(orig.ticket||{}),status:'pending'};
      dat.out.unshift({id:String(j.id||'OUT'+uid()),from:bx.address,name:bx.disp,to,subject,html:body.slice(0,50000),text:text(html).slice(0,5000),time:Date.now(),by:u.name});
      dat.out=dat.out.slice(0,150);await mbxWrite(bx.key,dat);
      return[200,{sent:true}];
    },
    'admin/review-decide':async b=>{
      const r=await dbq('UPDATE reviews SET status=$2 WHERE id=$1 RETURNING id',[String(b.id||''),b.status==='approved'?'approved':'rejected']);
      return r.length?[200,{}]:[404,{error:'Avis introuvable'}];
    },
    'admin/mail/delete':async b=>{
      const f=String(b.folder),id=String(b.id);
      if(!/^\d+$/.test(f)||!/^\d+$/.test(id))return[400,{error:'Message invalide'}];
      const a=await zacc();await zoho('DELETE',`accounts/${a}/folders/${f}/messages/${id}`);
      return[200,{}];
    }
  };

  let SVC=null;const svc=async()=>SVC||(SVC=await rd('services',DEFSV));
  const AEM=(E.ADMIN_EMAIL||'').toLowerCase();
  const boxOf=async(u,key)=>{
    const S=await svc(),isA=u.email===AEM;let m;
    if(key==='me'||key==='user:'+u.id){const s=S.find(x=>x.id===u.service);return u.mailbox&&s?{key:'user:'+u.id,address:u.mailbox+'@'+s.sub+'.'+MD,disp:u.name+' – '+s.name,label:'Ma boîte'}:null}
    if(m=/^svc:(\w+)$/.exec(key)){const s=S.find(x=>x.id===m[1]);if(!s||(!isA&&u.service!==s.id))return null;return{key:'svc:'+s.id,address:(s.alias||s.sub)+'@'+s.sub+'.'+MD,disp:s.name,label:s.name}}
    if(m=/^user:(\w+)$/.exec(key)){if(!isA)return null;const t=users.find(x=>x.id===m[1]),s=t&&S.find(x=>x.id===t.service);return t&&t.mailbox&&s?{key:'user:'+t.id,address:t.mailbox+'@'+s.sub+'.'+MD,disp:t.name+' – '+s.name,label:t.name}:null}
    return null;
  };

  /* Réception des mails (webhook Resend « email.received ») : on garde le contenu lu directement chez Resend */
  /* Webhook Stripe : on relit la session chez Stripe (rien n'est cru sur parole), protégé par un secret dans l'adresse */
  if(path==='stripe-webhook'){
    if(req.method!=='POST')return send(405,{error:'Méthode refusée'});
    const k=String(qs.get('k')||''),sec=String(E.STRIPE_WEBHOOK_KEY||'');
    if(sec.length<16||k.length!==sec.length||!crypto.timingSafeEqual(Buffer.from(k),Buffer.from(sec)))return send(401,{error:'Non autorisé'});
    if(!stripe)return send(500,{error:'Stripe non configuré'});
    if(!b||!['checkout.session.completed','checkout.session.async_payment_succeeded'].includes(b.type))return send(200,{ignored:true});
    const sid=String(b.data&&b.data.object&&b.data.object.id||'');
    if(!/^cs_\w+$/.test(sid))return send(400,{error:'Session invalide'});
    const ss=await stripe.checkout.sessions.retrieve(sid),orders=await rd('orders',[]),o=orders.find(x=>x.sessionId===sid);
    if(!o||ss.payment_status!=='paid'||ss.client_reference_id!==o.id)return send(200,{ignored:true});
    if(!o.paid){if(await settle(o.id,ss))await auditAdd('','Stripe (webhook)','Paiement confirmé','Commande '+o.id)}
    else if(o.invoice&&!o.invoiceSent)await sendInvoice(o,orders);
    return send(200,{ok:true});
  }

  /* Tâche quotidienne (Vercel Cron) : sauvegarde, relance des paniers, nettoyage */
  if(path==='cron'){
    const want='Bearer '+String(E.CRON_SECRET||''),got=String(req.headers.authorization||'');
    if(!E.CRON_SECRET||got.length!==want.length||!crypto.timingSafeEqual(Buffer.from(got),Buffer.from(want)))return send(401,{error:'Non autorisé'});
    const out={};
    try{out.backup=await snapshot('automatique')}catch(e){out.backupError=e.message}
    try{
      const flags=await rd('flags',{});let sent=0;
      if(flags.cartReminders){
        const due=await dbq("SELECT user_id,items FROM carts WHERE reminded_at IS NULL AND updated_at < now() - interval '24 hours' AND updated_at > now() - interval '7 days' LIMIT 100"),prods=await rd('products',[]);
        for(const c of due){
          const u=users.find(x=>x.id===c.user_id);let items=c.items;if(typeof items==='string'){try{items=JSON.parse(items)}catch{items=[]}}
          const lines=(items||[]).map(i=>{const p=prods.find(x=>x.id===i.id);return p&&(p.stock==null||p.stock>0)?`<li>${esc(p.name)} × ${i.qty} · ${eurc(p.price*i.qty)}</li>`:''}).filter(Boolean);
          await dbq('UPDATE carts SET reminded_at=now() WHERE user_id=$1',[c.user_id]);
          if(!u||u.banned||u.unsubscribed||!lines.length)continue;
          if(await mail(u.email,"Ton panier DidjoTheSHOP t'attend",`<div style="font-family:Arial,sans-serif;color:#142033"><p>Bonjour ${esc(u.name)}, tu as laissé des articles dans ton panier :</p><ul>${lines.join('')}</ul><p><a href="${origin}/#panier">Retrouver mon panier</a></p><p style="color:#6b7280;font-size:12px">Tu ne veux plus recevoir ces e-mails ? Décoche les e-mails de la boutique dans Mon compte, Préférences e-mail.</p></div>`))sent++;
        }
      }
      out.cartReminders=sent;
    }catch(e){out.cartError=e.message}
    try{
      const stale=await dbq("SELECT DISTINCT order_id FROM giftcard_uses WHERE status='reserved' AND t < now() - interval '26 hours'"),orders=await rd('orders',[]);let rel=0;
      for(const x of stale){const o=orders.find(y=>y.id===x.order_id);if(o&&o.paid){await dbq("UPDATE giftcard_uses SET status='used' WHERE order_id=$1 AND status='reserved'",[x.order_id])}else{await giftRelease(x.order_id);if(o){delete o.gift;delete o.due}rel++}}
      if(rel)await wr('orders',orders);out.giftReleased=rel;
    }catch(e){out.giftError=e.message}
    try{
      await dbq("DELETE FROM audit WHERE t < now() - interval '365 days'");await dbq('DELETE FROM visits WHERE day < CURRENT_DATE - 760');
      await dbq("DELETE FROM carts WHERE updated_at < now() - interval '30 days'");await dbq("DELETE FROM kv WHERE name LIKE 'settle-%' AND updated_at < now() - interval '1 day'");
    }catch(e){out.cleanError=e.message}
    try{
      const na=await rd('nlauto',{on:false,freq:'week',intro:'',seen:[],lastSent:0}),d=new Date();
      const due=na.on&&(na.freq==='month'?d.getUTCDate()===1:d.getUTCDay()===1)&&Date.now()-(na.lastSent||0)>6*864e5;
      if(due){
        const ps=await rd('products',[]),fresh=ps.filter(p=>!(na.seen||[]).includes(p.id)&&p.stock!==0);
        if(fresh.length){
          const rows=await dbq("SELECT email,token FROM newsletter WHERE status='active' ORDER BY created_at LIMIT 1000");
          if(rows.length){
            const prev={seen:na.seen,lastSent:na.lastSent};
            na.seen=ps.map(p=>p.id);na.lastSent=Date.now();await wr('nlauto',na);
            const subject=fresh.length===1?'Nouveau chez DidjoTheSHOP : '+fresh[0].name:'Les nouveautés DidjoTheSHOP';
            const sent=await nlSend(rows,subject,nlDigest(fresh,na.intro));
            if(!sent){na.seen=prev.seen;na.lastSent=prev.lastSent;await wr('nlauto',na)}
            else{const h=await rd('newsletters',[]);h.unshift({id:uid(),subject:subject+' (automatique)',date:Date.now(),sent,total:rows.length});await wr('newsletters',h.slice(0,30))}
            out.newsletterAuto=sent;
          }
        }
      }
    }catch(e){out.newsletterError=e.message}
    await auditAdd('','Tâche automatique','Sauvegarde et nettoyage quotidiens',JSON.stringify(out).slice(0,300));
    return send(200,out);
  }

  /* Compteur de visites : aucun cookie, aucune IP stockée, « Ne pas suivre » respecté */
  if(path==='hit'){
    const p0=String(b&&b.p||'').slice(0,60);
    const okp=/^\/(p\/[\w-]{4,40})?$/.test(p0)||['/contact','/login','/signup','/seller','/#panier','/#compte','/#plus','/#cadeau'].includes(p0);
    if(req.method!=='POST'||!okp||req.headers.dnt==='1'||limited('hit|'+ip,120,6e5))return res.status(204).end();
    await dbq("INSERT INTO visits(day,path,views,uniq) VALUES (CURRENT_DATE,'*',1,$1::int),(CURRENT_DATE,$2,1,0) ON CONFLICT (day,path) DO UPDATE SET views=visits.views+1, uniq=visits.uniq+EXCLUDED.uniq",[b.u?1:0,p0]);
    return res.status(204).end();
  }

  if(path==='inbound'){
    if(req.method!=='POST')return send(405,{error:'Méthode refusée'});
    const k=String(qs.get('k')||''),sec=String(E.INBOUND_SECRET||'');
    if(sec.length<16||k.length!==sec.length||!crypto.timingSafeEqual(Buffer.from(k),Buffer.from(sec)))return send(401,{error:'Non autorisé'});
    if(!b||b.type!=='email.received')return send(200,{ignored:true});
    const id=String(b.data&&b.data.email_id||'');
    if(!/^[\w-]{10,80}$/.test(id))return send(400,{error:'Identifiant invalide'});
    const r=await fetch('https://api.resend.com/emails/receiving/'+id+'?html_format=cid',{headers:{Authorization:'Bearer '+E.RESEND_API_KEY}});
    if(!r.ok){console.error('Resend receiving',r.status,await r.text().catch(()=>''));return send(502,{error:'Lecture du mail impossible'})}
    const d=await r.json(),S=await svc();
    const tos=[...new Set([...(d.to||[]),...(d.cc||[]),...(d.received_for||[])].map(x=>addr(x).toLowerCase()).filter(Boolean))];
    const msg={id,mid:String(d.message_id||'').slice(0,200),from:addr(d.from),name:fromName(d.from),to:tos.join(', ').slice(0,300),subject:String(d.subject||'(sans objet)').slice(0,200),text:String(d.text||'').slice(0,40000),html:String(d.html||'').slice(0,50000),time:Date.parse(d.created_at)||Date.now(),ticket:{status:'new'},unread:true,att:(d.attachments||[]).filter(a=>a.content_disposition!=='inline').map(a=>String(a.filename||'fichier').slice(0,80)).slice(0,10)};
    const done=new Set();
    for(const a of tos){
      const [local,dom]=a.split('@'),s=S.find(x=>dom===x.sub+'.'+MD);if(!s)continue;
      const owner=users.find(u=>!u.banned&&u.service===s.id&&u.mailbox&&String(u.mailbox).toLowerCase()===local);
      const key=owner?'user:'+owner.id:'svc:'+s.id;
      if(done.has(key))continue;done.add(key);
      const bx=await mbxRead(key);if(bx.in.some(m=>m.id===id))continue;
      bx.in.unshift(msg);bx.in=bx.in.slice(0,150);await mbxWrite(key,bx);
    }
    return send(200,{ok:true,delivered:done.size});
  }

  /* ---------- Newsletter publique : inscription avec confirmation, désinscription en un clic ---------- */
  const nlPage=(title,msg,btn)=>`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · DidjoTheSHOP</title><style>body{font-family:Arial,sans-serif;background:#f9fafb;color:#142033;margin:0;padding:24px}.c{max-width:480px;margin:40px auto;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:24px;text-align:center}button{margin-top:12px;padding:10px 18px;border:0;border-radius:10px;background:#4f46e5;color:#fff;font-size:15px;cursor:pointer}</style></head><body><div class="c"><h2>${esc(title)}</h2><p>${msg}</p>${btn||''}<p><a href="/">← Retour à la boutique</a></p></div></body></html>`;
  const nlHtmlOut=(code,h)=>{res.setHeader('Content-Type','text/html; charset=utf-8');return res.status(code).end(h)};
  if(path==='newsletter/subscribe'){
    if(req.method!=='POST')return send(405,{error:'Méthode refusée'});
    const em=String(b.email||'').trim().toLowerCase().slice(0,120);
    if(!/^\S+@\S+\.\S+$/.test(em))return send(400,{error:'Adresse e-mail invalide'});
    const r=await dbq("INSERT INTO newsletter(email,name,status,token,source) VALUES($1,'','pending',$2,'site') ON CONFLICT (email) DO UPDATE SET status=CASE WHEN newsletter.status='active' THEN 'active' ELSE 'pending' END, token=CASE WHEN newsletter.status='active' THEN newsletter.token ELSE EXCLUDED.token END RETURNING status,token",[em,crypto.randomBytes(16).toString('hex')]);
    if(r[0].status==='pending')await mail(em,'Confirme ton inscription à la newsletter DidjoTheSHOP',`<div style="font-family:Arial,sans-serif;color:#142033"><p>Tu as demandé à recevoir la newsletter DidjoTheSHOP (nouveautés et offres).</p><p><a href="${origin}/api/newsletter/confirm?t=${r[0].token}">Confirmer mon inscription</a></p><p style="color:#6b7280;font-size:13px">Si tu n'es pas à l'origine de cette demande, ignore ce mail : tu ne recevras rien.</p></div>`);
    return send(200,{message:"Merci ! Si cette adresse n'est pas déjà inscrite, un e-mail de confirmation vient de t'être envoyé : clique sur le lien qu'il contient pour valider ton inscription."});
  }
  if(path==='newsletter/confirm'){
    const t=String(qs.get('t')||'');
    if(!/^[a-f0-9]{32}$/.test(t))return nlHtmlOut(400,nlPage('Lien invalide','Ce lien de confirmation est invalide ou a expiré.'));
    const r=await dbq("UPDATE newsletter SET status='active', confirmed_at=now(), unsub_at=NULL WHERE token=$1 AND status IN ('pending','active') RETURNING email",[t]);
    return r.length?nlHtmlOut(200,nlPage('Inscription confirmée ✅','Merci ! Tu recevras désormais la newsletter DidjoTheSHOP. Tu peux te désabonner à tout moment depuis chaque e-mail.')):nlHtmlOut(400,nlPage('Lien invalide','Ce lien de confirmation est invalide ou a expiré. Tu peux te réinscrire depuis le bas de la page d\'accueil.'));
  }
  if(path==='newsletter/unsub'){
    const t=String(qs.get('t')||'');
    if(!/^[a-f0-9]{32}$/.test(t))return nlHtmlOut(400,nlPage('Lien invalide','Ce lien de désinscription est invalide.'));
    if(req.method==='POST'){await dbq("UPDATE newsletter SET status='unsub', unsub_at=now() WHERE token=$1",[t]);return nlHtmlOut(200,nlPage('Désinscription confirmée','Tu ne recevras plus la newsletter DidjoTheSHOP.'))}
    return nlHtmlOut(200,nlPage('Se désabonner de la newsletter','Confirme que tu ne veux plus recevoir la newsletter DidjoTheSHOP.',`<form method="POST" action="/api/newsletter/unsub?t=${t}"><button>Me désabonner</button></form>`));
  }

  const MT=await rd('maintenance',{on:false});
  if(path==='maintenance')return send(200,{on:!!MT.on});
  if(MT.on&&!admin&&!['me','logout','verify'].includes(path)){
    const admLogin=path==='login'&&String(b.email||'').trim().toLowerCase()===(E.ADMIN_EMAIL||'').toLowerCase();
    if(!admLogin)return send(503,{error:'Maintenance en cours : réessaie dans quelques instants',maintenance:true});
  }

  const S0=staff?await svc():[],my=emp?(S0.find(s=>s.id===user.service)||null):null,myP=emp?(my?my.perms:LEGACY):null;
  const can=p=>admin||(!!myP&&myP.includes(p));
  if(path.startsWith('admin/')){
    if(!staff)return send(403,{error:'Accès refusé'});
    if(!user.totp)return send(403,{error:"2FA obligatoire : active l'application d'authentification (authentification en 2 étapes) dans ton compte, puis reviens ici.",need2fa:true});
    if(emp&&!EMP_OK.some(x=>path===x||(x.endsWith('/')&&path.startsWith(x))))return send(403,{error:"Action réservée à l'administrateur principal"});
    const need=PERMP[path]||(path.startsWith('admin/mail/')?'contact':'');
    if(need&&!can(need))return send(403,{error:"Ton service n'a pas accès à cette fonction"});
    const G=GATED[path];
    if(G){
      const mailT=path==='admin/mail-html'||path==='admin/mail/send'||path==='admin/mbx/send'||path==='admin/news-send';
      const must=emp&&(mailT?(my?my.approveMail!==false:true):(my?my.approveActions!==false:true));
      if(!must){const[c,o]=await G(b,{by:user});return send(c,o)}
      const er=precheck(path,b);if(er)return send(400,{error:er});
      const pl=b.html!==undefined?{...b,html:clean(b.html)}:b;
      if(JSON.stringify(pl).length>80000)return send(400,{error:'Demande trop volumineuse'});
      let nm='';if(path==='admin/product'&&b.id)nm=((await rd('products',[])).find(x=>x.id===b.id)||{}).name||'';
      const rs=await rd('requests',[]);
      const r={id:'RQ'+uid().toUpperCase(),by:user.id,byName:user.name,byEmail:user.email,path,label:labelOf(path,pl,nm),payload:pl,status:'pending',date:Date.now()};
      rs.push(r);await wr('requests',rs.slice(-300));req._aud='DEMANDE créée : '+r.label;
      await mail(E.ADMIN_EMAIL,'Validation requise : '+r.label,`<p><b>${esc(user.name)}</b> (${esc(user.email)}) demande :</p><p><b>${esc(r.label)}</b></p><p><a href="${origin}/admin#validations">Accepter ou refuser dans le panel admin</a></p>`);
      return send(200,{pending:true,id:r.id});
    }
  }

  if(path==='giftcard/check'){
    const code=normCode(qs.get('code'));
    if(!code)return send(400,{error:'Code invalide : il ressemble à DJ-XXXX-XXXX-XXXX'});
    const g=await giftGet(code);if(!g)return send(404,{error:'Carte cadeau introuvable'});
    return send(200,{code:g.code,balance:g.balance_cents,amount:g.amount_cents,status:g.status,expired:!!g.expired,expires:g.expires_at||'',usable:giftUsable(g)});
  }
  if(path==='reviews'){
    const pid=String(qs.get('product')||'');if(!/^[\w-]{4,40}$/.test(pid))return send(400,{error:'Article invalide'});
    const agg=await dbq("SELECT count(*)::int AS n, avg(rating)::float AS avg FROM reviews WHERE product_id=$1 AND status='approved'",[pid]);
    const list=await dbq("SELECT name,rating,body,created_at::text AS created_at FROM reviews WHERE product_id=$1 AND status='approved' ORDER BY created_at DESC LIMIT 50",[pid]);
    let can=false,mine=null;
    if(user){const my=await dbq('SELECT status FROM reviews WHERE product_id=$1 AND user_id=$2',[pid,user.id]);mine=my.length?my[0].status:null;if(!mine)can=(await rd('orders',[])).some(o=>o.userId===user.id&&o.paid&&(o.items||[]).some(i=>i.id===pid))}
    return send(200,{count:agg[0]?agg[0].n:0,avg:agg[0]&&agg[0].avg?Math.round(agg[0].avg*10)/10:0,list,can,mine});
  }
  if(path==='products')return send(200,{descLimit:clampLimit((await rd('flags',{})).descLimit),products:(await rd('products',[])).map(pubP).sort((a,b)=>!!b.collab-!!a.collab),shipping:(await rd('settings',{shipping:0})).shipping});
  if(path==='me')return send(200,user?{...pub(user),newsletter:await nlOn(user.email)}:null);
  if(path==='logout'){setCk('',0);return send(200,{})}
  if(path==='register'){
    const email=String(b.email||'').trim().toLowerCase(),name=String(b.name||'').trim().slice(0,60);
    if(email===(E.ADMIN_EMAIL||'').toLowerCase())return send(403,{error:'Cette adresse est réservée'});
    if(!name||!/^\S+@\S+\.\S+$/.test(email))return send(400,{error:'Nom et email valide requis'});
    {const pe=pwProblem(b.password);if(pe)return send(400,{error:pe})}
    if(users.some(u=>u.email===email))return send(409,{error:'Un compte existe déjà avec cet email'});
    const u={id:uid(),name,email,hash:hash(b.password),banned:false,created:Date.now(),newcomer:true,nlOptin:b.newsletter==='on'||b.newsletter===true};
    users.push(u);return issue(u);
  }
  if(path==='login'){
    const em=String(b.email||'').trim().toLowerCase(),isAdm=em===(E.ADMIN_EMAIL||'').toLowerCase();
    const lfKeys=['ip:'+ip,'em:'+crypto.createHash('sha256').update(em).digest('hex').slice(0,32)],lfWait=await lfCheck(lfKeys);
    if(lfWait>0)return send(429,{error:'Trop de tentatives de connexion : réessaie dans '+(lfWait>=60?Math.ceil(lfWait/60)+' minute(s)':lfWait+' secondes')});
    if(isAdm&&!E.ADMIN_PASSWORD)return send(500,{error:'ADMIN_PASSWORD manquant dans les variables Vercel'});
    let u=users.find(x=>x.email===em);
    if(isAdm&&!u){u={id:uid(),name:'Admin',email:em,hash:'',banned:false,created:Date.now()};users.push(u)}
    if(!u){await lfFail(lfKeys);return send(401,{error:'Email ou mot de passe incorrect'})}
    
    const pw=Buffer.from(String(b.password||'')),ap=Buffer.from(E.ADMIN_PASSWORD||'');
    const good=isAdm?pw.length===ap.length&&crypto.timingSafeEqual(pw,ap):ok(String(b.password||''),u.hash);
    if(!good){await lfFail(lfKeys);return send(401,{error:'Email ou mot de passe incorrect'})}
    if(u.banned)return send(403,{error:'Ce compte est suspendu'});
    await lfOk(lfKeys);
    u.fails=0;
    if(u.totp&&!b.mail){u.pend={exp:Date.now()+6e5,tries:0};await wr('users',users);return send(200,{step:'code',email:u.email,method:'totp'})}
    delete u.pend;return issue(u);
  }
  if(path==='verify'){
    const u=users.find(x=>x.email===String(b.email||'').trim().toLowerCase());
    const code=String(b.code||'').replace(/\s/g,'');
    if(u&&!u.banned&&u.totp&&u.pend&&u.pend.exp>Date.now()){
      const st=totpCheck(u.totp.secret,code,u.totp.last||0);
      if(!st){u.pend.tries++;if(u.pend.tries>=5)delete u.pend;await wr('users',users);return send(400,{error:'Code incorrect'})}
      u.totp.last=st;delete u.pend;u.verified=true;await wr('users',users);start(u);await welcome(u);if(u.email===(E.ADMIN_EMAIL||'').toLowerCase()||u.employee)await auditAdd(u.id,u.name,'Connexion','2FA');return send(200,pub(u));
    }
    if(!u||u.banned||!u.code||u.code.exp<Date.now())return send(400,{error:'Code expiré : reconnecte-toi pour en recevoir un nouveau'});
    const g=sign('c'+u.id+code);
    if(!crypto.timingSafeEqual(Buffer.from(g),Buffer.from(u.code.h))){u.code.tries++;if(u.code.tries>=5)delete u.code;await wr('users',users);return send(400,{error:'Code incorrect'})}
    delete u.code;delete u.pend;u.verified=true;await wr('users',users);start(u);await welcome(u);if(u.email===(E.ADMIN_EMAIL||'').toLowerCase()||u.employee)await auditAdd(u.id,u.name,'Connexion','code par mail');return send(200,pub(u));
  }
  if(path==='employees')return send(200,users.filter(u=>u.employee&&!u.banned).map(u=>({name:u.name})));
  if(path==='product'){const id=qs.get('id');const p=(await rd('products',[])).find(x=>x.id===id);if(!p)return send(404,{error:'Article introuvable'});const s=p.sellerId&&users.find(u=>u.id===p.sellerId);return send(200,{...pubP(p),seller:s&&s.seller?s.seller.shop:''})}
  if(path==='set-password'){
    const t=String(b.token||''),u=users.find(x=>x.invite&&x.invite.h===sign('i'+t));
    if(!t||!u||u.invite.exp<Date.now())return send(400,{error:"Lien invalide ou expiré : demande un nouveau mail à l'administrateur"});
    {const pe=pwProblem(b.password);if(pe)return send(400,{error:pe})}
    u.hash=hash(String(b.password));u.sv=(u.sv||0)+1;delete u.invite;u.verified=true;await wr('users',users);return send(200,{});
  }
  if(!user)return send(401,{error:'Connecte-toi pour continuer'});

  if(path==='newsletter/set'){await nlSet(user.email,user.name,!!b.on,'compte');return send(200,{on:!!b.on})}
  if(path==='giftcard/buy'){
    if(!stripe)return send(500,{error:'STRIPE_SECRET_KEY manquant dans les variables Vercel'});
    const amount=Math.round(Number(b.amount));
    if(!(amount>=5&&amount<=500))return send(400,{error:'Le montant doit être entre 5 € et 500 €'});
    if(b.accept!==true)return send(400,{error:"Tu dois accepter que la carte cadeau n'est ni remboursable ni échangeable"});
    const rn=String(b.recipientName||'').trim().slice(0,60),re=String(b.recipientEmail||'').trim().toLowerCase().slice(0,120),msg=String(b.message||'').trim().slice(0,300);
    if(re&&!/^\S+@\S+\.\S+$/.test(re))return send(400,{error:'Adresse e-mail du destinataire invalide'});
    const o={id:'DJ'+uid().toUpperCase(),userId:user.id,email:user.email,items:[{id:'giftcard',name:'Carte cadeau '+amount+' €',price:amount*100,sub:false,virtual:true,sellerId:'',qty:1,gift:true}],shipping:0,total:amount*100,address:'',status:'En attente de paiement',tracking:'',paid:false,date:Date.now(),virtualConsent:Date.now(),giftcard:{amount:amount*100,recipientName:rn,recipientEmail:re,message:msg}};
    const orders=await rd('orders',[]);orders.push(o);await wr('orders',orders);
    let url=null;try{url=await checkout(o,orders)}catch(e){console.error('Stripe carte cadeau',e.message)}
    if(!url)return send(502,{error:'Paiement indisponible pour le moment, réessaie plus tard'});
    return send(200,{url,id:o.id});
  }
  if(path==='giftcard/mine'){
    if(stripe){
      for(const o of (await rd('orders',[])).filter(x=>x.userId===user.id&&x.giftcard&&!x.paid&&x.sessionId).slice(-5)){
        try{const ss=await stripe.checkout.sessions.retrieve(o.sessionId);if(ss&&ss.payment_status==='paid'&&ss.client_reference_id===o.id)await settle(o.id,ss)}catch(e){console.error('Confirmation carte cadeau',e.message)}
      }
    }
    return send(200,(await dbq('SELECT '+GC_COLS+' FROM giftcards WHERE buyer_id=$1 ORDER BY created_at DESC LIMIT 100',[user.id])).map(gcPub));
  }
  if(path==='giftcard/send'){
    const code=normCode(b.code),email=String(b.email||'').trim().toLowerCase();
    if(!code||!/^\S+@\S+\.\S+$/.test(email))return send(400,{error:'Code ou adresse e-mail invalide'});
    const r=await dbq('SELECT '+GC_COLS+' FROM giftcards WHERE code=$1 AND buyer_id=$2',[code,user.id]);
    if(!r.length)return send(404,{error:'Carte introuvable'});
    if(!giftUsable(r[0]))return send(400,{error:"Cette carte n'est plus utilisable"});
    const msg=String(b.message||r[0].message||'').trim().slice(0,300);
    const sent=await mail(email,`${user.name} t'offre une carte cadeau DidjoTheSHOP 🎁`,giftMailHtml({...r[0],message:msg},{buyerName:user.name,toBuyer:false,origin}));
    return sent?send(200,{}):send(502,{error:"Le mail n'a pas pu être envoyé, réessaie plus tard"});
  }
  if(path==='giftcard/print'){
    const code=normCode(qs.get('code')),r=code?await dbq('SELECT '+GC_COLS+' FROM giftcards WHERE code=$1'+(admin?'':' AND buyer_id=$2'),admin?[code]:[code,user.id]):[];
    if(!r.length)return send(404,{error:'Carte introuvable'});
    res.setHeader('Content-Type','text/html; charset=utf-8');res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:");
    return res.status(200).end(giftPrintPage(r[0]));
  }
  if(path==='tour/done'){user.tourDone=true;await wr('users',users);return send(200,{})}
  if(path==='cart/save'){
    const items=(Array.isArray(b.items)?b.items:[]).slice(0,40).map(i=>({id:String(i.id||'').slice(0,40),qty:Math.min(99,Math.max(1,i.qty|0))})).filter(i=>i.id);
    if(!items.length)await dbq('DELETE FROM carts WHERE user_id=$1',[user.id]);
    else await dbq('INSERT INTO carts(user_id,items,updated_at,reminded_at) VALUES($1,$2::jsonb,now(),NULL) ON CONFLICT (user_id) DO UPDATE SET items=EXCLUDED.items, updated_at=now(), reminded_at=NULL',[user.id,JSON.stringify(items)]);
    return send(200,{});
  }
  if(path==='review/add'){
    const pid=String(b.productId||''),rating=parseInt(b.rating,10),body=String(b.text||'').trim().slice(0,800);
    if(!/^[\w-]{4,40}$/.test(pid)||!(rating>=1&&rating<=5)||body.length<5)return send(400,{error:'Note de 1 à 5 et avis de 5 caractères minimum'});
    if(!(await rd('orders',[])).some(o=>o.userId===user.id&&o.paid&&(o.items||[]).some(i=>i.id===pid)))return send(403,{error:'Seuls les clients ayant acheté cet article peuvent laisser un avis'});
    const nm=String(user.name||'Client').trim().split(/\s+/),display=(nm[0]+(nm[1]?' '+nm[1][0].toUpperCase()+'.':'')).slice(0,40);
    const r=await dbq('INSERT INTO reviews(id,product_id,user_id,name,rating,body) VALUES($1,$2,$3,$4,$5::int,$6) ON CONFLICT (product_id,user_id) DO NOTHING RETURNING id',[uid()+uid(),pid,user.id,display,rating,body]);
    if(!r.length)return send(409,{error:'Tu as déjà donné ton avis sur cet article'});
    mail(E.ADMIN_EMAIL,'Nouvel avis à modérer',`<p>${esc(display)} a laissé un avis ${rating}/5. Modère-le dans le panel admin, onglet Avis.</p>`);
    return send(200,{});
  }
  const pwCheck=async pw=>{
    if(user.lock>Date.now())return 'Trop de tentatives : réessaie dans quelques minutes';
    if(user.hash&&ok(String(pw||''),user.hash)){user.fails=0;return ''}
    user.fails=(user.fails||0)+1;if(user.fails>=5){user.lock=Date.now()+9e5;user.fails=0}
    await wr('users',users);return 'Mot de passe incorrect';
  };
  if(path==='logout-all'){user.sv=(user.sv||0)+1;await wr('users',users);setCk('',0);return send(200,{})}
  if(path==='profile'){
    const name=String(b.name||'').trim().slice(0,60);
    if(!name)return send(400,{error:'Le nom est requis'});
    user.name=name;user.address=String(b.address||'').trim().slice(0,400);
    if(b.unsubscribed!==undefined) user.unsubscribed=!!b.unsubscribed;
    await wr('users',users);return send(200,pub(user));
  }
  if(path==='password'){
    if(admin)return send(400,{error:'Le mot de passe admin se change dans les variables Vercel (ADMIN_PASSWORD)'});
    const er=await pwCheck(b.current);if(er)return send(401,{error:er});
    {const pe=pwProblem(b.next);if(pe)return send(400,{error:pe})}
    user.hash=hash(String(b.next));user.sv=(user.sv||0)+1;await wr('users',users);start(user);return send(200,{});
  }
  if(path==='email/change'){
    if(admin)return send(400,{error:"L'adresse du compte administrateur ne peut pas être changée"});
    const em=String(b.email||'').trim().toLowerCase();
    if(!/^\S+@\S+\.\S+$/.test(em))return send(400,{error:'Adresse e-mail invalide'});
    if(em===(E.ADMIN_EMAIL||'').toLowerCase()||users.some(u=>u.email===em))return send(409,{error:'Cette adresse est déjà utilisée'});
    const er=await pwCheck(b.password);if(er)return send(401,{error:er});
    if(user.emailChange&&user.emailChange.sent>Date.now()-3e4)return send(429,{error:'Attends 30 secondes avant de redemander un code'});
    const c=String(crypto.randomInt(0,1e6)).padStart(6,'0');
    user.emailChange={email:em,h:sign('e'+user.id+em+c),exp:Date.now()+6e5,tries:0,sent:Date.now()};await wr('users',users);
    const sent=await mail(em,'Confirme ta nouvelle adresse DidjoTheSHOP',`<p>Ton code : <b style="font-size:20px;letter-spacing:3px">${c}</b></p><p>Il est valable 10 minutes. Si ce n'est pas toi, ignore ce mail.</p>`);
    return sent?send(200,{}):send(502,{error:"Impossible d'envoyer le code, réessaie plus tard"});
  }
  if(path==='email/confirm'){
    const c=user.emailChange,code=String(b.code||'').replace(/\s/g,'');
    if(!c||c.exp<Date.now())return send(400,{error:'Code expiré : recommence le changement d\'adresse'});
    if(!crypto.timingSafeEqual(Buffer.from(sign('e'+user.id+c.email+code)),Buffer.from(c.h))){c.tries++;if(c.tries>=5)delete user.emailChange;await wr('users',users);return send(400,{error:'Code incorrect'})}
    if(users.some(u=>u.email===c.email&&u.id!==user.id))return send(409,{error:'Cette adresse est déjà utilisée'});
    user.email=c.email;delete user.emailChange;user.sv=(user.sv||0)+1;await wr('users',users);
    if(stripe&&user.stripeId){try{await stripe.customers.update(user.stripeId,{email:user.email})}catch(e){console.error('Stripe email',e.message)}}
    start(user);return send(200,pub(user));
  }

  if(path==='totp/setup'){
    if(user.totp)return send(400,{error:"L'application d'authentification est déjà activée"});
    const secret=b32enc(crypto.randomBytes(20));user.totpTmp=secret;await wr('users',users);
    const uri='otpauth://totp/DidjoTheSHOP:'+encodeURIComponent(user.email)+'?secret='+secret+'&issuer=DidjoTheSHOP&algorithm=SHA1&digits=6&period=30';
    return send(200,{secret,uri});
  }
  if(path==='totp/enable'){
    if(!user.totpTmp)return send(400,{error:'Recommence : clique sur « Activer » pour générer une nouvelle clé'});
    const st=totpCheck(user.totpTmp,String(b.code||'').replace(/\s/g,''));
    if(!st)return send(400,{error:'Code incorrect. Vérifie l\'heure de ton téléphone et réessaie'});
    user.totp={secret:user.totpTmp,last:st};delete user.totpTmp;await wr('users',users);return send(200,pub(user));
  }
  if(path==='totp/disable'){
    if(!user.totp)return send(400,{error:"L'application d'authentification n'est pas activée"});
    const st=totpCheck(user.totp.secret,String(b.code||'').replace(/\s/g,''),user.totp.last||0);
    if(!st)return send(400,{error:'Code incorrect'});
    delete user.totp;delete user.pend;await wr('users',users);return send(200,pub(user));
  }
  if(path==='plus/status'){
    await plusRefresh(user,qs.get('refresh')==='1');const p=user.plus||{};
    return send(200,{active:!!p.active,interval:p.interval||'',until:p.until||0,cancel:!!p.cancel,price:PLUS});
  }
  if(path==='plus/subscribe'){
    if(!stripe)return send(500,{error:'STRIPE_SECRET_KEY manquant dans les variables Vercel'});
    const iv=b.interval==='year'?'year':'month';
    if(await plusRefresh(user,true))return send(400,{error:'Tu es déjà membre Plus : gère ton abonnement depuis ton compte'});
    const s=await stripe.checkout.sessions.create({ui_mode:'hosted_page',mode:'subscription',customer:await stripeCustomer(user),client_reference_id:user.id,metadata:{kind:'plus',userId:user.id},subscription_data:{metadata:{kind:'plus',userId:user.id}},line_items:[{quantity:1,price_data:{currency:'eur',unit_amount:iv==='year'?PLUS.year:PLUS.month,recurring:{interval:iv},product_data:{name:'DidjoTheSHOP Plus – '+(iv==='year'?'annuel':'mensuel'),description:'Livraison offerte et livraison plus rapide en point relais'}}}],success_url:origin+'/?plus=ok',cancel_url:origin+'/#plus',allow_promotion_codes:true,payment_method_collection:'always'});
    return send(200,{url:s.url});
  }
  if(path==='invoice'){
    const o=(await rd('orders',[])).find(x=>x.id===String(qs.get('id')||'')&&(admin||x.userId===user.id));
    if(!o||!o.paid||!o.invoice)return send(404,{error:'Facture introuvable'});
    if(qs.get('pdf')==='1'){res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition','attachment; filename="Facture-'+o.invoice.no+'.pdf"');return res.status(200).end(invoicePdf(o,users))}
    res.setHeader('Content-Type','text/html; charset=utf-8');res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https: data:");
    return res.status(200).end(invoicePage(o,users));
  }
  if(path==='orders')return send(200,(await rd('orders',[])).filter(o=>o.userId===user.id&&!o.archived).reverse());
  if(path==='order'){
    const prods=await rd('products',[]),{shipping}=await rd('settings',{shipping:0});
    let optErr='';
    const items=(Array.isArray(b.items)?b.items:[]).slice(0,40).map(i=>{const p=prods.find(x=>x.id===i.id);if(!p)return null;const sel=pickOpts(p,i.opts);if(sel.err){optErr=sel.err;return null}return{id:p.id,name:p.name,price:p.price,sub:!!p.sub,virtual:!!p.virtual,sellerId:p.sellerId||'',qty:Math.min(99,Math.max(1,i.qty|0)),...(sel.v.length?{opts:sel.v}:{})}}).filter(Boolean);
    if(optErr)return send(400,{error:optErr});
    const MQ=Math.max(1,parseInt(E.MAX_QTY_ITEM,10)||10),MO=Math.max(MQ,parseInt(E.MAX_QTY_ORDER,10)||20),qn={};
    items.forEach(i=>{qn[i.name]=(qn[i.name]||0)+i.qty});
    const overI=Object.entries(qn).find(([,q])=>q>MQ);
    if(overI)return send(400,{error:'Maximum '+MQ+' exemplaires par article (« '+overI[0]+' »)'});
    if(items.reduce((a,i)=>a+i.qty,0)>MO)return send(400,{error:'Maximum '+MO+' articles par commande'});
    const need={};items.forEach(i=>{need[i.id]=(need[i.id]||0)+i.qty});
    const lack=prods.find(p=>p.stock!=null&&need[p.id]>p.stock);
    if(lack)return send(400,{error:lack.stock>0?`Stock insuffisant pour « ${lack.name} » : il en reste ${lack.stock}`:`« ${lack.name} » est épuisé`});
    const hasReal=items.some(i=>!i.virtual),hasVirt=items.some(i=>i.virtual);
    const plus=await plusRefresh(user),relay=plus&&hasReal&&b.mode==='relay',ship=hasReal&&!plus?shipping:0;
    if(!items.length||(hasReal&&!relay&&String(b.address||'').trim().length<10))return send(400,{error:'Panier vide ou adresse incomplète'});
    if(relay&&String(b.relay||'').trim().length<8)return send(400,{error:'Indique le point relais choisi (nom et adresse)'});
    if(hasVirt&&b.acceptVirtual!==true)return send(400,{error:'Tu dois accepter que les articles virtuels ne sont pas remboursables'});
    const o={id:'DJ'+uid().toUpperCase(),userId:user.id,email:user.email,items,shipping:ship,total:items.reduce((a,i)=>a+i.price*i.qty,0)+ship,address:relay?'POINT RELAIS : '+String(b.relay).trim().slice(0,350):String(b.address||'').slice(0,400),plus:plus&&hasReal,relay:!!relay,status:'En attente de paiement',tracking:'',paid:false,date:Date.now(),virtualConsent:hasVirt?Date.now():0};
    if(b.gift&&b.gift.code){
      if(items.some(i=>i.sellerId||i.sub))return send(400,{error:"La carte cadeau ne peut pas être utilisée avec les articles de vendeurs partenaires ni avec les abonnements : paie normalement ou retire ces articles."});
      const g=await giftReserve(b.gift.code,o.total,o.id);if(g.err)return send(400,{error:g.err});
      o.gift={code:g.code,applied:g.applied};o.due=o.total-g.applied;
    }
    const orders=await rd('orders',[]);orders.push(o);await wr('orders',orders);
    
    let url=null;
    if(o.gift&&o.due===0){await settle(o.id,{amount_total:0,customer_details:{name:user.name}});return send(200,{...o,paid:true,url:null})}
    if(stripe){try{url=await checkout(o,orders)}catch(e){console.error('Stripe',e.message)}}
    return send(200,{...o,url});
  }
  if(path==='order/cancel'){
    const orders=await rd('orders',[]),o=orders.find(x=>x.id===b.orderId&&x.userId===user.id);
    if(!o)return send(404,{error:'Commande introuvable'});
    const r=await cancelUnpaid(o,orders);
    return r==='error'?send(502,{error:'Annulation impossible, réessaie'}):send(200,{paid:r==='paid'});
  }
  if(path==='cards'){
    if(!stripe||!user.stripeId)return send(200,[]);
    try{const l=await stripe.paymentMethods.list({customer:user.stripeId,type:'card',limit:10});return send(200,l.data.map(p=>({brand:p.card.brand,last4:p.card.last4})))}catch{return send(200,[])}
  }
  if(path==='portal'){
    if(!stripe)return send(500,{error:'STRIPE_SECRET_KEY manquant dans les variables Vercel'});
    try{
      const par={customer:await stripeCustomer(user),return_url:origin+'/#compte'};
      if(b.flow==='payment_method')par.flow_data={type:'payment_method_update'};
      const s=await stripe.billingPortal.sessions.create(par);
      return send(200,{url:s.url});
    }catch(e){console.error('Portail',e.message);return send(500,{error:"Portail Stripe indisponible : dans Stripe, active le portail client (Paramètres > Facturation > Portail client) et autorise la mise à jour des moyens de paiement"})}
  }
  if(path==='pay'||path==='pay/confirm'){
    if(!stripe)return send(500,{error:'STRIPE_SECRET_KEY manquant dans les variables Vercel'});
    let orders,o;for(let i=0;i<4;i++){orders=await rd('orders',[]);o=orders.find(x=>x.id===b.orderId&&x.userId===user.id);if(o)break;await new Promise(r=>setTimeout(r,1200))}
    if(!o)return send(404,{error:'Commande introuvable'});
    if(o.paid){if(!o.transferred&&o.sessionId){await payout(o).catch(e=>console.error('Payout',e.message));await wr('orders',orders)}if(o.invoice&&!o.invoiceSent)await sendInvoice(o,orders);return send(200,{paid:true})}
    if(path==='pay')return send(200,{url:await checkout(o,orders)});
    const s=o.sessionId?await stripe.checkout.sessions.retrieve(o.sessionId):null;
    if(s&&s.payment_status==='paid'&&s.client_reference_id===o.id){await settle(o.id,s);return send(200,{paid:true})}
    return send(200,{paid:false});
  }

  /* ---------- Panel admin / employés ---------- */
  if(path==='admin/data'){
    const S=await svc(),ad=u=>{const sv=S.find(x=>x.id===u.service);return u.mailbox&&sv?u.mailbox+'@'+sv.sub+'.'+MD:''};
    const ulist=(admin||can('bulkmail'))?users.map(u=>({id:u.id,created:u.created||0,isAdmin:u.email===AEM,name:u.name,email:u.email,banned:u.banned,employee:!!u.employee,plus:!!(u.plus&&u.plus.active),unsubscribed:!!u.unsubscribed,service:u.service||'',mailbox:u.mailbox||'',address:admin?ad(u):'',seller:u.seller?{status:u.seller.status,shop:u.seller.shop,type:u.seller.type,siret:admin?u.seller.siret:'',desc:admin?u.seller.desc:''}:null})):[];
    let noteCounts={order:{},user:{}};if(can('orders')){try{for(const r of await dbq('SELECT kind,target,count(*)::int AS n FROM notes GROUP BY kind,target'))(noteCounts[r.kind]||(noteCounts[r.kind]={}))[r.target]=r.n}catch(e){}}
    const fl=await rd('flags',{});
    return send(200,{noteCounts,descLimit:clampLimit(fl.descLimit),flags:admin?fl:{},role:admin?'admin':'employee',zoho:!!(E.ZOHO_CLIENT_ID&&E.ZOHO_REFRESH_TOKEN)&&can('contact'),perms:admin?Object.keys(PERMS):myP,svcName:my?my.name:'',maildomain:MD,services:admin?S:[],permList:admin?PERMS:{},products:can('products')?await rd('products',[]):[],orders:can('orders')?(await rd('orders',[])).reverse().map(o=>({...o,name:users.find(u=>u.id===o.userId)?.name||''})):[],users:ulist,shipping:(await rd('settings',{shipping:0})).shipping});
  }

  if(path==='admin/requests'){
    const rs=(await rd('requests',[])).slice().reverse();
    return send(200,admin?rs.slice(0,150):rs.filter(r=>r.by===user.id).slice(0,50).map(({payload,...r})=>r));
  }
  if(path==='admin/request-decide'){
    if(!admin)return send(403,{error:"Action réservée à l'administrateur principal"});
    const rs=await rd('requests',[]),r=rs.find(x=>x.id===b.id);
    if(!r||r.status!=='pending')return send(404,{error:'Demande introuvable ou déjà traitée'});
    const who=users.find(u=>u.id===r.by);
    if(b.approve){
      try{const[c,o]=await GATED[r.path](r.payload,{by:users.find(u=>u.id===r.by)||null});if(c>=400)throw new Error(o.error||'Erreur')}
      catch(e){return send(500,{error:"L'action n'a pas pu être exécutée : "+e.message+' (la demande reste en attente)'})}
      r.status='approved';
    }else{r.status='rejected';r.reason=String(b.reason||'').slice(0,300)}
    r.done=Date.now();await wr('requests',rs);req._aud=(r.status==='approved'?'ACCEPTÉE':'REFUSÉE')+' : '+r.label+' (demandé par '+r.byName+')';
    if(who)await mail(who.email,r.status==='approved'?'Demande acceptée':'Demande refusée',`<p>${r.status==='approved'?'Ta demande a été <b>acceptée</b> et exécutée':'Ta demande a été <b>refusée</b>'} :</p><p><b>${esc(r.label)}</b></p>${r.reason?`<p>Motif : ${esc(r.reason)}</p>`:''}`);
    return send(200,{});
  }

  const NOADM=()=>send(403,{error:"Action réservée à l'administrateur principal"});
  if(path==='admin/news-auto'){
    if(!admin)return NOADM();
    const cur=await rd('nlauto',{on:false,freq:'week',intro:'',seen:[],lastSent:0}),view=()=>({on:!!cur.on,freq:cur.freq==='month'?'month':'week',intro:cur.intro||'',lastSent:cur.lastSent||0});
    if(req.method==='POST'){
      const ps=await rd('products',[]);
      if(b.preview){
        const to=String(E.ADMIN_EMAIL||'').toLowerCase();if(!to)return send(400,{error:'ADMIN_EMAIL manquant dans Vercel'});
        if(!ps.length)return send(400,{error:"Aucun article en ligne pour faire l'aperçu"});
        const n=await nlSend([{email:to,token:'0'.repeat(32)}],'[APERÇU] Les nouveautés DidjoTheSHOP',nlDigest(ps.slice(-3),cur.intro||''));
        return n?send(200,{preview:true}):send(502,{error:"Resend a refusé l'envoi : vérifie la clé API et le domaine"});
      }
      const on=!!b.on;
      if(on&&!cur.on)cur.seen=ps.map(p=>p.id);
      cur.on=on;cur.freq=b.freq==='month'?'month':'week';cur.intro=String(b.intro||'').trim().slice(0,500);
      await wr('nlauto',cur);return send(200,view());
    }
    return send(200,view());
  }
  if(path==='admin/news-list'){
    const cnt={active:0,pending:0,unsub:0};
    for(const x of await dbq('SELECT status,count(*)::int AS n FROM newsletter GROUP BY status'))cnt[x.status]=x.n;
    const subs=await dbq('SELECT email,name,status,source,created_at::text AS created_at FROM newsletter ORDER BY created_at DESC LIMIT 2000');
    return send(200,{counts:cnt,subs,history:await rd('newsletters',[])});
  }
  if(path==='admin/giftcards'){
    if(!admin)return NOADM();
    const sm=(await dbq("SELECT count(*)::int AS n, coalesce(sum(amount_cents),0)::int AS sold, coalesce(sum(balance_cents) FILTER (WHERE status='active' AND (expires_at IS NULL OR expires_at > now())),0)::int AS bal FROM giftcards"))[0];
    if(qs.get('summary')==='1')return send(200,{sum:sm});
    const q=String(qs.get('q')||'').trim().slice(0,60);
    const rows=q?await dbq('SELECT '+GC_COLS+' FROM giftcards WHERE code ILIKE $1 OR buyer_email ILIKE $1 OR recipient_email ILIKE $1 ORDER BY created_at DESC LIMIT 200',['%'+q+'%']):await dbq('SELECT '+GC_COLS+' FROM giftcards ORDER BY created_at DESC LIMIT 200');
    return send(200,{sum:sm,cards:rows.map(gcPub)});
  }
  if(path==='admin/giftcard-uses'){
    if(!admin)return NOADM();const code=normCode(qs.get('code'));if(!code)return send(400,{error:'Code invalide'});
    return send(200,await dbq('SELECT order_id,amount_cents,status,t::text AS t FROM giftcard_uses WHERE code=$1 ORDER BY id DESC',[code]));
  }
  if(path==='admin/giftcard-create'){
    if(!admin)return NOADM();
    const amount=Math.round(Number(b.amount)),re=String(b.email||'').trim().toLowerCase().slice(0,120),msg=String(b.message||'').trim().slice(0,300),rn=String(b.name||'').trim().slice(0,60);
    if(!(amount>=1&&amount<=1000))return send(400,{error:'Le montant doit être entre 1 € et 1000 €'});
    if(re&&!/^\S+@\S+\.\S+$/.test(re))return send(400,{error:'Adresse e-mail invalide'});
    let code='';
    for(let k=0;k<6&&!code;k++){const c=genCode();const r=await dbq("INSERT INTO giftcards(code,amount_cents,balance_cents,buyer_id,buyer_email,recipient_name,recipient_email,message,order_id,source,expires_at) VALUES($1,$2::int,$2::int,$3,$4,$5,$6,$7,$8,'admin', now() + $9::int * interval '1 month') ON CONFLICT (code) DO NOTHING RETURNING code",[c,amount*100,user.id,user.email,rn,re,msg,'',GIFT_MONTHS]);if(r.length)code=c}
    if(!code)return send(500,{error:'Génération du code impossible'});
    if(re)await mail(re,"Une carte cadeau DidjoTheSHOP t'attend 🎁",giftMailHtml(await giftGet(code),{buyerName:'DidjoTheSHOP',toBuyer:false,origin}));
    req._aud='Carte cadeau créée : '+amount+' € ('+code.slice(0,7)+'-…)'+(re?' envoyée à '+re:'');
    return send(200,{code});
  }
  if(path==='admin/giftcard-toggle'){
    if(!admin)return NOADM();const code=normCode(b.code);
    if(!code||!['active','disabled'].includes(b.status))return send(400,{error:'Demande invalide'});
    const r=await dbq('UPDATE giftcards SET status=$2 WHERE code=$1 RETURNING code',[code,b.status]);
    return r.length?send(200,{}):send(404,{error:'Carte introuvable'});
  }
  if(path==='admin/audit'){
    if(!admin)return NOADM();
    const lim=Math.max(1,Math.min(1000,parseInt(qs.get('limit'),10)||300));
    return send(200,await dbq('SELECT id,t::text AS t,actor,action,detail FROM audit ORDER BY id DESC LIMIT '+lim));
  }
  if(path==='admin/backups'){if(!admin)return NOADM();return send(200,await dbq('SELECT id,t::text AS t,kind,length(data::text) AS size FROM backups ORDER BY id DESC LIMIT 30'))}
  if(path==='admin/backup-now'){if(!admin)return NOADM();return send(200,{keys:await snapshot('manuelle')})}
  if(path==='admin/backup-get'){
    if(!admin)return NOADM();const id=String(qs.get('id')||'');if(!/^\d+$/.test(id))return send(400,{error:'Identifiant invalide'});
    const r=await dbq('SELECT t::text AS t,data FROM backups WHERE id=$1::bigint',[id]);if(!r.length)return send(404,{error:'Sauvegarde introuvable'});
    let d=r[0].data;if(typeof d==='string')d=JSON.parse(d);return send(200,{date:Date.parse(r[0].t)||Date.now(),data:d});
  }
  if(path==='admin/flags'){
    if(!admin)return NOADM();
    if(req.method==='POST'){const f=await rd('flags',{});if(b.cartReminders!==undefined)f.cartReminders=!!b.cartReminders;if(b.descLimit!==undefined)f.descLimit=clampLimit(b.descLimit);await wr('flags',f);return send(200,f)}
    return send(200,await rd('flags',{}));
  }
  if(path==='admin/promos'){
    if(!admin)return NOADM();if(!stripe)return send(500,{error:'STRIPE_SECRET_KEY manquant'});
    const l=await stripe.promotionCodes.list({limit:100}),mine=await rd('promos',{});
    return send(200,l.data.map(x=>({id:x.id,code:x.code,active:x.active,used:x.times_redeemed||0,max:x.max_redemptions||0,exp:x.expires_at?x.expires_at*1000:0,info:mine[x.id]||null})));
  }
  if(path==='admin/promo-create'){
    if(!admin)return NOADM();if(!stripe)return send(500,{error:'STRIPE_SECRET_KEY manquant'});
    const code=String(b.code||'').trim().toUpperCase(),type=b.type==='amount'?'amount':'percent',val=Number(b.value);
    if(!/^[A-Z0-9_-]{3,20}$/.test(code))return send(400,{error:'Code : 3 à 20 caractères (lettres, chiffres, - ou _)'});
    if(type==='percent'?!(val>=1&&val<=100):!(val>0&&val<=10000))return send(400,{error:type==='percent'?'Pourcentage entre 1 et 100':'Montant en euros invalide'});
    const max=Math.max(0,parseInt(b.max,10)||0),exp=b.expires?Math.floor(Date.parse(b.expires+'T23:59:59')/1000):0;
    if(b.expires&&!(exp>Date.now()/1000))return send(400,{error:"Date d'expiration invalide ou déjà passée"});
    const cp=await stripe.coupons.create(type==='percent'?{percent_off:val,duration:'once',name:code}:{amount_off:Math.round(val*100),currency:'eur',duration:'once',name:code});
    const base={code,active:true,...(max?{max_redemptions:max}:{}),...(exp?{expires_at:exp}:{}),...(b.first?{restrictions:{first_time_transaction:true}}:{})};
    let pc;try{pc=await stripe.promotionCodes.create({...base,promotion:{type:'coupon',coupon:cp.id}})}catch(e1){try{pc=await stripe.promotionCodes.create({...base,coupon:cp.id})}catch(e2){return send(502,{error:'Stripe a refusé le code : '+(e2.message||e1.message)})}}
    const mine=await rd('promos',{});mine[pc.id]={code,type,value:val,first:!!b.first,created:Date.now()};await wr('promos',mine);
    return send(200,{id:pc.id});
  }
  if(path==='admin/promo-toggle'){
    if(!admin)return NOADM();if(!stripe)return send(500,{error:'STRIPE_SECRET_KEY manquant'});
    if(!/^promo_\w+$/.test(String(b.id||'')))return send(400,{error:'Code invalide'});
    await stripe.promotionCodes.update(String(b.id),{active:!!b.active});return send(200,{});
  }
  if(path==='admin/reviews'){
    const st=['pending','approved','rejected'].includes(qs.get('status'))?qs.get('status'):'pending';
    return send(200,await dbq('SELECT id,product_id,name,rating,body,status,created_at::text AS created_at FROM reviews WHERE status=$1 ORDER BY created_at DESC LIMIT 100',[st]));
  }
  if(path==='admin/notes'||path==='admin/note-add'||path==='admin/note-del'){
    if(path==='admin/note-del'){if(!admin)return NOADM();await dbq('DELETE FROM notes WHERE id=$1::bigint',[String(/^\d+$/.test(String(b.id))?b.id:0)]);return send(200,{})}
    const kind=String((path==='admin/notes'?qs.get('kind'):b.kind)||''),target=String((path==='admin/notes'?qs.get('target'):b.target)||'');
    if(!['order','user'].includes(kind)||!/^[\w-]{1,40}$/.test(target))return send(400,{error:'Note invalide'});
    if(path==='admin/notes')return send(200,await dbq('SELECT id,author,body,t::text AS t FROM notes WHERE kind=$1 AND target=$2 ORDER BY id DESC LIMIT 100',[kind,target]));
    const body=String(b.text||'').trim().slice(0,1000);if(!body)return send(400,{error:'Écris une note'});
    await dbq('INSERT INTO notes(kind,target,author,body) VALUES($1,$2,$3,$4)',[kind,target,user.name,body]);return send(200,{});
  }
  if(path==='admin/visits'){
    if(!admin)return NOADM();
    const from=/^\d{4}-\d{2}-\d{2}$/.test(String(qs.get('from')||''))?qs.get('from'):'1970-01-01',days={},pages={};
    for(const x of await dbq('SELECT day::text AS day, path, views, uniq FROM visits WHERE day >= $1::date ORDER BY day',[from])){if(x.path==='*')days[x.day]={day:x.day,views:x.views,uniq:x.uniq};else pages[x.path]=(pages[x.path]||0)+x.views}
    return send(200,{days:Object.values(days),pages:Object.entries(pages).sort((a,c)=>c[1]-a[1]).slice(0,15).map(([path,views])=>({path,views}))});
  }
  if(path==='admin/service-save'){
    if(!admin)return send(403,{error:"Action réservée à l'administrateur principal"});
    const S=await svc(),name=String(b.name||'').trim().slice(0,40),sub=String(b.sub||'').trim().toLowerCase(),alias=String(b.alias||sub).trim().toLowerCase();
    if(name.length<2)return send(400,{error:'Nom du service requis (2 caractères minimum)'});
    if(!/^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/.test(sub)||RESERVED.includes(sub))return send(400,{error:'Sous-domaine invalide ou réservé (lettres minuscules, chiffres et tirets)'});
    if(!/^[a-z0-9][a-z0-9._-]{0,30}$/.test(alias))return send(400,{error:'Adresse partagée invalide'});
    const cur=S.find(x=>x.id===b.id);
    if(S.some(x=>x.id!==(cur&&cur.id)&&x.sub===sub))return send(409,{error:'Ce sous-domaine est déjà utilisé par un autre service'});
    if(cur&&users.some(u=>u.service===cur.id&&String(u.mailbox||'').toLowerCase()===alias))return send(400,{error:"Cette adresse partagée est déjà la boîte d'un compte"});
    const v={id:cur?cur.id:uid(),name,sub,alias,perms:(Array.isArray(b.perms)?b.perms:[]).filter(p=>PERMS[p]),approveMail:b.approveMail!==false,approveActions:b.approveActions!==false};
    if(cur)S[S.indexOf(cur)]=v;else S.push(v);
    await wr('services',S);return send(200,{id:v.id});
  }
  if(path==='admin/service-delete'){
    if(!admin)return send(403,{error:"Action réservée à l'administrateur principal"});
    const S=await svc();
    if(users.some(u=>u.service===b.id))return send(400,{error:'Des comptes utilisent encore ce service : change leur service avant de le supprimer'});
    await wr('services',S.filter(x=>x.id!==b.id));return send(200,{});
  }

  /* Boîtes mail Resend des services et des comptes */
  if(path==='admin/mbx/boxes'){
    const S=await svc(),out=[],stat=async k=>{const l=(await mbxRead(k)).in.filter(m=>!m.del);return{unread:l.filter(m=>m.unread).length,open:l.filter(m=>((m.ticket&&m.ticket.status)||'new')!=='resolved').length}};
    const me=await boxOf(user,'me');if(me)out.push({key:'me',label:'Ma boîte',address:me.address,...await stat(me.key)});
    if(admin){
      for(const sv of S){const bx=await boxOf(user,'svc:'+sv.id);out.push({key:bx.key,label:'Service '+sv.name+' (partagée)',address:bx.address,...await stat(bx.key)})}
      for(const u of users.filter(x=>x.mailbox&&x.service&&!x.banned)){const bx=await boxOf(user,'user:'+u.id);if(bx)out.push({key:bx.key,label:u.name+' · '+((S.find(x=>x.id===u.service)||{}).name||''),address:bx.address,unread:0})}
    }else{
      const sv=S.find(x=>x.id===user.service);
      if(sv){const bx=await boxOf(user,'svc:'+sv.id);out.push({key:bx.key,label:'Boîte du service '+sv.name,address:bx.address,...await stat(bx.key)})}
    }
    return send(200,out);
  }
  if(path==='admin/mbx/ticket'){
    const bx=await boxOf(user,String(b.box||'me'));if(!bx)return send(403,{error:'Boîte mail inaccessible'});
    const d=await mbxRead(bx.key),m=d.in.find(x=>x.id===String(b.id)&&!x.del);if(!m)return send(404,{error:'Message introuvable'});
    if(b.status!==undefined){if(!['new','open','pending','resolved'].includes(b.status))return send(400,{error:'Statut invalide'});m.ticket={...(m.ticket||{}),status:b.status}}
    if(b.assignee!==undefined)m.ticket={...(m.ticket||{}),assignee:b.assignee==='me'?user.id:'',assigneeName:b.assignee==='me'?user.name:''};
    await mbxWrite(bx.key,d);return send(200,{});
  }
  if(path==='admin/mbx/list'||path==='admin/mbx/read'||path==='admin/mbx/delete'){
    const bx=await boxOf(user,String((path==='admin/mbx/delete'?b.box:qs.get('box'))||'me'));
    if(!bx)return send(403,{error:'Boîte mail inaccessible'});
    const f=(path==='admin/mbx/delete'?b.f:qs.get('f'))==='out'?'out':'in',d=await mbxRead(bx.key);
    if(path==='admin/mbx/list')return send(200,{address:bx.address,messages:d[f].filter(m=>!m.del).slice(0,100).map(m=>({id:m.id,from:m.from,name:m.name||'',to:m.to,subject:m.subject,time:m.time,unread:!!m.unread&&f==='in',status:(m.ticket&&m.ticket.status)||'new',assignee:(m.ticket&&m.ticket.assigneeName)||'',att:(m.att||[]).length>0,summary:String(m.text||'').replace(/\s+/g,' ').slice(0,100)}))});
    const id=String(path==='admin/mbx/delete'?b.id:qs.get('id')||''),m=d[f].find(x=>x.id===id&&!x.del);
    if(!m)return send(404,{error:'Message introuvable'});
    if(path==='admin/mbx/delete'){m.del=true;await mbxWrite(bx.key,d);return send(200,{})}
    const own=bx.key==='user:'+user.id||(!!user.service&&bx.key==='svc:'+user.service);
    if(m.unread&&own){m.unread=false;await mbxWrite(bx.key,d)}
    return send(200,{html:m.html||'',text:m.text||'',att:m.att||[],mid:m.mid||''});
  }

  /* Boîte mail Zoho (lecture) */
  if(path==='admin/mail/folders'){
    const a=await zacc(),j=await zoho('GET',`accounts/${a}/folders`);
    return send(200,(j.data||[]).map(f=>({id:String(f.folderId),name:f.folderName,type:f.folderType||'',unread:Number(f.unreadCount)||0})));
  }
  if(path==='admin/mail/list'){
    const f=String(qs.get('folder')||''),s=Math.max(1,parseInt(qs.get('start'))||1);
    if(!/^\d+$/.test(f))return send(400,{error:'Dossier invalide'});
    const a=await zacc(),j=await zoho('GET',`accounts/${a}/messages/view?folderId=${f}&start=${s}&limit=40&sortBy=date&sortorder=false`);
    return send(200,{messages:(j.data||[]).map(m=>({id:String(m.messageId),folder:String(m.folderId||f),from:addr(m.fromAddress)||String(m.fromAddress||''),name:String(m.sender||''),to:String(m.toAddress||''),subject:String(m.subject||'(sans objet)'),summary:String(m.summary||''),time:Number(m.receivedTime)||0,unread:String(m.status)==='0',att:String(m.hasAttachment)==='1'}))});
  }
  if(path==='admin/mail/read'){
    const f=String(qs.get('folder')||''),id=String(qs.get('id')||'');
    if(!/^\d+$/.test(f)||!/^\d+$/.test(id))return send(400,{error:'Message invalide'});
    const a=await zacc(),j=await zoho('GET',`accounts/${a}/folders/${f}/messages/${id}/content`);
    zoho('PUT',`accounts/${a}/updatemessage`,{mode:'markAsRead',messageId:[id]}).catch(e=>console.error('Zoho markAsRead',e.message));
    return send(200,{html:String(j.data?.content||'')});
  }

  if(path==='admin/invoice-send'){
    if(!admin)return send(403,{error:"Action réservée à l'administrateur principal"});
    const orders=await rd('orders',[]),o=orders.find(x=>x.id===b.id);
    if(!o||!o.paid)return send(404,{error:'Commande payée introuvable'});
    const ok2=await sendInvoice(o,orders,true);
    return ok2?send(200,{}):send(502,{error:"La facture est enregistrée mais le mail n'a pas pu être envoyé (vérifie Resend)"});
  }
  if(path==='admin/backup'){
    if(!admin)return send(403,{error:"Action réservée à l'administrateur principal"});
    const r=await dbq('SELECT name,value FROM kv ORDER BY name');
    return send(200,{date:Date.now(),data:Object.fromEntries(r.filter(x=>!String(x.name).startsWith('settle-')).map(x=>[x.name,x.value]))});
  }
  if(path==='admin/restore'){
    if(!admin)return send(403,{error:"Action réservée à l'administrateur principal"});
    if(b.replace!==true)return send(400,{error:'Confirmation requise'});
    const items=b.data&&typeof b.data==='object'&&!Array.isArray(b.data)?Object.entries(b.data):(b.name?[[b.name,b.value]]:[]);
    const done=[];
    for(const[n,v]of items){if(!/^[\w-]{1,80}$/.test(n)||v===null||typeof v!=='object')continue;await wr(n,v);done.push(n)}
    if(!done.length)return send(400,{error:'Fichier vide ou invalide : il doit contenir du JSON (par exemple users.json)'});
    return send(200,{restored:done});
  }
  if(path==='admin/migrate-blob'){
    if(!admin)return send(403,{error:"Action réservée à l'administrateur principal"});
    const cur=await rd('users',[]);
    if(cur.length>1&&b.force!==true)return send(409,{error:'La base Neon contient déjà des comptes : migration refusée pour ne rien écraser'});
    let list;try{({list}=await import('@vercel/blob'))}catch{return send(500,{error:'@vercel/blob n\'est pas installé : garde-le dans package.json pour migrer'})}
    const pre='db-'+E.DB_SECRET+'/',done=[];let cursor;
    try{do{const r=await list({prefix:pre,cursor,limit:1000});
      for(const bl of r.blobs){const name=bl.pathname.slice(pre.length).replace(/\.json$/,'');if(!/^[\w-]{1,80}$/.test(name))continue;const v=await(await fetch(bl.url+'?t='+Date.now())).json();await wr(name,v);done.push(name)}
      cursor=r.hasMore?r.cursor:undefined}while(cursor)}
    catch(e){return send(502,{error:'Lecture de Vercel Blob impossible : '+e.message,migrated:done})}
    return send(200,{migrated:done});
  }
  if(path==='admin/maintenance'){
    const on=!!b.on;
    if(!!MT.on===on)return send(200,{on,sent:0,total:0,unchanged:true});
    await wr('maintenance',{on,at:Date.now()});
    const m=on?MAIL_START:MAIL_END;
    const to=[...new Set(users.filter(u=>!u.banned && !u.unsubscribed && u.email).map(u=>u.email))];
    const sent=await mailAll(to,m.s,m.t);
    return send(200,{on,sent,total:to.length});
  }
  if(path==='admin/user-create'){
    const email=String(b.email||'').trim().toLowerCase(),name=String(b.name||'').trim().slice(0,60);
    if(!name||!/^\S+@\S+\.\S+$/.test(email))return send(400,{error:'Nom et email valide requis'});
    if(users.some(u=>u.email===email))return send(409,{error:'Un compte existe déjà avec cet email'});
    const S=await svc(),sv=String(b.service||''),mbx=String(b.mailbox||'').trim().toLowerCase();
    if(sv&&!S.some(s=>s.id===sv))return send(400,{error:'Service introuvable'});
    if(mbx){const er=sv?mbCheck(S,sv,mbx,users,''):'Choisis un service pour créer une adresse mail';if(er)return send(400,{error:er})}
    const tok=crypto.randomBytes(32).toString('base64url');
    users.push({id:uid(),name,email,hash:hash(crypto.randomBytes(24).toString('hex')),banned:false,created:Date.now(),employee:true,service:sv,mailbox:mbx,verified:true,invite:{h:sign('i'+tok),exp:Date.now()+1728e5}});
    await wr('users',users);
    const sent=await mail(email,'Bienvenue dans la Team DTK : choisis ton mot de passe',`<p>Bonjour ${esc(name)}, un compte employé DidjoTheSHOP vient d'être créé pour toi.</p>${mbx?`<p>Ton adresse professionnelle : <b>${esc(mbx+'@'+S.find(s=>s.id===sv).sub+'.'+MD)}</b></p>`:''}<p><a href="${origin}/set-password.html?t=${tok}">Choisir mon mot de passe</a> (lien valable 48 h)</p>`);
    return send(200,{name,email,sent});
  }
  if(path==='admin/user-update'){
    const u=users.find(x=>x.id===b.id);
    if(!u)return send(404,{error:'Utilisateur introuvable'});
    if(b.employee!==undefined) u.employee=!!b.employee;
    const S=await svc();
    if(b.service!==undefined){const sv=String(b.service||'');if(sv&&!S.some(s=>s.id===sv))return send(400,{error:'Service introuvable'});u.service=sv;if(!sv)u.mailbox=''}
    if(b.mailbox!==undefined){const mb=String(b.mailbox||'').trim().toLowerCase();if(mb&&!u.service)return send(400,{error:'Choisis d\'abord un service'});u.mailbox=mb}
    if(u.mailbox){const er=mbCheck(S,u.service,u.mailbox,users,u.id);if(er)return send(400,{error:er})}
    await wr('users',users);
    return send(200,{});
  }
  if(path==='admin/user-delete'){
    const uIndex = users.findIndex(x=>x.id===b.id);
    if(uIndex < 0) return send(404,{error:'Utilisateur introuvable'});
    const u = users[uIndex];
    if(u.email === (E.ADMIN_EMAIL||'').toLowerCase()) return send(403,{error:'Impossible de supprimer le compte administrateur principal'});
    users.splice(uIndex, 1);
    await wr('users',users);
    return send(200,{});
  }
  if(path==='admin/seller'){
    const u=users.find(x=>x.id===b.id);if(!u||!u.seller)return send(404,{error:'Demande introuvable'});
    if(b.approve){
      if(!stripe)return send(500,{error:'STRIPE_SECRET_KEY manquant'});
      if(!u.seller.stripeId){const a=await stripe.accounts.create({type:'express',country:'FR',email:u.email,capabilities:{transfers:{requested:true}},business_type:u.seller.type,business_profile:{name:u.seller.shop},metadata:{userId:u.id}});u.seller.stripeId=a.id}
      u.seller.status='approved';await wr('users',users);
      await mail(u.email,'Ta demande vendeur est acceptée',`<p>Bienvenue ! Termine la vérification d'identité et d'entreprise (par Stripe) dans ton espace vendeur pour recevoir tes gains : <a href="${origin}/seller.html">${origin}/seller.html</a></p>`);
    }else{u.seller.status='rejected';u.seller.reason=String(b.reason||'').slice(0,300);await wr('users',users);await mail(u.email,'Ta demande vendeur',`<p>Ta demande n'a pas été acceptée.</p><p>${esc(u.seller.reason)}</p>`)}
    return send(200,{});
  }
  if(path==='admin/upload'){const[c,o]=await upload(b);return send(c,o)}
  if(path==='admin/ban'){const u=users.find(x=>x.id===b.id);if(u&&u.email!==user.email){u.banned=!!b.banned;await wr('users',users)}return send(200,{})}
  if(path==='admin/order-delete'){const orders=await rd('orders',[]),o=orders.find(x=>x.id===b.id);if(!o||!o.archived)return send(400,{error:'Seules les commandes livrées (archivées) peuvent être supprimées'});await wr('orders',orders.filter(x=>x.id!==b.id));return send(200,{})}
  if(path.startsWith('admin/'))return send(404,{error:'Introuvable'});

  /* ---------- Espace vendeur ---------- */
  const S=user.seller,pct=Number(E.COMMISSION_PCT||10);
  const ready=async()=>{if(!S||!S.stripeId)return false;try{const a=await stripe.accounts.retrieve(S.stripeId);S.ready=a.capabilities?.transfers==='active'&&!!a.details_submitted;S.payouts=!!a.payouts_enabled;await wr('users',users)}catch(e){console.error(e.message)}return !!S.ready};
  if(path==='seller/apply'){
    if(S&&S.status!=='rejected')return send(400,{error:'Une demande existe déjà'});
    const shop=String(b.shop||'').trim().slice(0,80),siret=String(b.siret||'').replace(/\s/g,'');
    if(!shop||!/^\d{9}(\d{5})?$/.test(siret)||!['individual','company'].includes(b.type))return send(400,{error:'Nom de boutique, type et SIRET (9 ou 14 chiffres) requis'});
    user.seller={status:'pending',shop,type:b.type,siret,desc:String(b.desc||'').slice(0,500),date:Date.now()};await wr('users',users);
    await mail(E.ADMIN_EMAIL,'Nouvelle demande vendeur',`<p>${esc(shop)} (${esc(user.email)}) demande à devenir vendeur. Réponds depuis l'admin, onglet Vendeurs.</p>`);
    return send(200,{});
  }
  if(path==='seller/me'){if(S&&S.status==='approved')await ready();return send(200,{seller:S?{status:S.status,shop:S.shop,reason:S.reason||'',ready:!!S.ready}:null,pct})}
  if(path.startsWith('seller/')&&!(S&&S.status==='approved'))return send(403,{error:"Espace réservé aux vendeurs acceptés"});
  if(path==='seller/onboard'){const l=await stripe.accountLinks.create({account:S.stripeId,refresh_url:origin+'/seller.html',return_url:origin+'/seller.html',type:'account_onboarding'});return send(200,{url:l.url})}
  if(path==='seller/dashboard'){const l=await stripe.accounts.createLoginLink(S.stripeId);return send(200,{url:l.url})}
  if(path==='seller/upload'){const[c,o]=await upload(b);return send(c,o)}
  if(path==='seller/products')return send(200,(await rd('products',[])).filter(p=>p.sellerId===user.id));
  if(path==='seller/product'){
    if(!await ready())return send(403,{error:"Termine d'abord la vérification Stripe pour pouvoir vendre"});
    let ps=await rd('products',[]);const old=ps.find(x=>x.id===b.id);
    if(b.id&&(!old||old.sellerId!==user.id))return send(403,{error:'Article introuvable'});
    if(b.del)ps=ps.filter(p=>p.id!==b.id);
    else{const imgs=(Array.isArray(b.images)?b.images:[]).map(String).filter(okU).slice(0,10);
      const p={...(old||{}),id:old?old.id:uid(),sellerId:user.id,name:String(b.name||'').slice(0,80),desc:String(b.desc||'').slice(0,2000),price:Math.round(Number(b.price)*100)||0,image:imgs[0]||'',images:imgs,sub:false,virtual:!!b.virtual};
      if(!p.name||p.price<=0)return send(400,{error:'Nom et prix requis'});
      old?ps[ps.indexOf(old)]=p:ps.push(p)}
    await wr('products',ps);return send(200,{});
  }
  if(path==='seller/orders')return send(200,(await rd('orders',[])).filter(o=>o.paid&&o.items.some(i=>i.sellerId===user.id)).reverse().map(o=>{const it=o.items.filter(i=>i.sellerId===user.id);return{id:o.id,date:o.date,address:o.address,items:it.map(i=>i.name+(i.opts&&i.opts.length?' ('+optTxt(i)+')':'')+' ×'+i.qty),net:Math.floor(it.reduce((a,i)=>a+i.price*i.qty,0)*(100-pct)/100),tracking:(o.sellerShip||{})[user.id]||'',paidOut:!!o.transferred}}));
  if(path==='seller/order'){
    const orders=await rd('orders',[]),o=orders.find(x=>x.id===b.id&&x.paid&&x.items.some(i=>i.sellerId===user.id));if(!o)return send(404,{error:'Commande introuvable'});
    const t=String(b.tracking||'').slice(0,80);o.sellerShip={...(o.sellerShip||{}),[user.id]:t};await wr('orders',orders);
    if(t)await mail(o.email,`Commande ${o.id} : expédiée par ${S.shop}`,`<p>Ton colis de <b>${esc(S.shop)}</b> est expédié. Code de suivi : <b>${esc(t)}</b></p>`);
    return send(200,{});
  }
  send(404,{error:'Introuvable'});
}
