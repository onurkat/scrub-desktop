import { packedGiven, packedSurnames } from "./namelists.js";
const foldName = s => s.normalize('NFD').replace(/\p{M}/gu,'').replace(/ı/g,'i').toLowerCase();
let lists;
function nameLists() {
  if (!lists) {
    const unpack = packed => { let last=''; return new Set(packed.split('|').map(row => last=last.slice(0,parseInt(row[0],36))+row.slice(1))); };
    lists={given:unpack(packedGiven),surname:unpack(packedSurnames)};
  }
  return lists;
}
const stop = new Set(('sir madam team everyone all customer support service inc llc gmbh ltd limited corp corporation company holdings group street road avenue lane drive boulevard strasse straße sokak caddesi monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december montag dienstag mittwoch donnerstag freitag samstag sonntag lundi mardi mercredi jeudi vendredi samedi dimanche lunes martes miercoles jueves viernes sabado domingo pazartesi sali carsamba persembe cuma cumartesi pazar ocak subat mart nisan mayis haziran temmuz agustos eylul ekim kasim aralik chatgpt claude gemini copilot perplexity deepseek grok mistral meta openai microsoft google apple dear hello hi regards best sincerely thanks cheers sehr geehrte geehrter bonjour merhaba cordialement saygilarimla mit freundlichen grussen terms conditions privacy policy total amount project meeting contract').split(' '));
const title = '(?:Mr|Mrs|Ms|Mx|Dr|Prof|Herr|Frau|M|Mme|Sr|Sra|Bay|Bayan|Hr|Fr)\\.?';
const word = "[\\p{Lu}][\\p{L}\\p{M}]*(?:[-’'][\\p{L}\\p{M}]+)*";
const sequence = word+'(?:[ \\t]+'+word+'){0,2}';
const titles = new RegExp('(?<![\\p{L}\\p{N}])('+title+')[ \\t]+('+sequence+')','gu');
const greetings = new RegExp('(?<![\\p{L}\\p{N}])(?:Dear|Hi|Hello|Sehr geehrte[r]?|Bonjour|Merhaba|Hola|Estimad[oa])[ \\t]+(?:'+title+'[ \\t]+)?('+sequence+')','gu');
const tokens = new RegExp(word,'gu');
/** Local deterministic spans; reasons are locale keys, never user-facing English. */
export function personMatches(text, exceptions=[]) {
  const {given,surname}=nameLists(), found=[], blocked=new Uint8Array(text.length);
  const excluded=new Set((Array.isArray(exceptions)?exceptions:[]).filter(x=>typeof x==='string').map(foldName));
  for(const re of [/\b(?:Johnson\s*&\s*Johnson|Wells\s+Fargo)\b/g,/```[\s\S]*?(?:```|$)/g,/~~~[\s\S]*?(?:~~~|$)/g,/`[^`\n]*`/g,/(?:https?:\/\/|www\.)[^\s<>]+/gi,/(?:[A-Za-z]:[\\/]|\/[\p{L}.]|\.\.?\/)[^\s<>]*/gu]) for(const m of text.matchAll(re)) blocked.fill(1,m.index,m.index+m[0].length);
  const valid=(start,end)=>{
    const value=text.slice(start,end), parts=value.split(/\s+/).map(foldName);
    if (!/\p{Ll}/u.test(value)) {
      const before=/[\p{Lu}]+(?:[ \t]+[\p{Lu}]+)*[ \t]+$/u.exec(text.slice(0,start))?.[0]||'';
      const after=/^[ \t]+[\p{Lu}]+(?:[ \t]+[\p{Lu}]+)*/u.exec(text.slice(end))?.[0]||'';
      if ((before+value+after).trim().split(/\s+/).length>3) return false;
    }
    if(!value||excluded.has(foldName(value))||parts.some(p=>stop.has(p)||excluded.has(p)))return false;
    for(let i=start;i<end;i++)if(blocked[i])return false;
    if(/[\p{L}\p{N}_]/u.test(text[start-1]||'')||/[\p{L}\p{N}_]/u.test(text[end]||''))return false;
    if(/^\s*(?:&|Inc\b|LLC\b|GmbH\b|Ltd\b|A\.Ş\.|Street\b|Road\b|Avenue\b)/iu.test(text.slice(end)))return false;
    return true;
  };
  const add=(start,end,reason,detail)=>{if(valid(start,end))found.push({start,end,value:text.slice(start,end),category:'PERSON',rank:15,reason,detail});};
  for (const m of text.matchAll(/(?<!\p{L})(?:ad[ıi]?[ \t]+soyad[ıi]?|full name)[ \t]*[:=][ \t]*([\p{L}’'-]+(?:[ \t]+[\p{L}’'-]+){1,2})(?=[ \t]*(?:$|[,;|<]))/gimu))
    add(m.index + m[0].length - m[1].length, m.index + m[0].length, 'nameHeader');
  for(const m of text.matchAll(titles))add(m.index+m[0].length-m[2].length,m.index+m[0].length,'nameTitle',m[1]);
  for(const m of text.matchAll(greetings))add(m.index+m[0].length-m[1].length,m.index+m[0].length,'nameGreeting');
  let offset=0, signoff=-10;
  for(const line of text.split('\n')){
    const clean=line.trim();
    if(/^(?:Regards|Best(?: regards)?|Sincerely|Thanks|Cheers|Mit freundlichen Grüßen|Cordialement|Saygılarımla|Saludos|Atentamente)[,!\s]*$/iu.test(clean))signoff=0;
    else if(signoff>=0&&signoff<=2&&new RegExp('^'+sequence+'[,]?$','u').test(clean)){
      const name=clean.replace(/,$/,'');add(offset+line.indexOf(name),offset+line.indexOf(name)+name.length,'nameSignoff');
    }
    if(signoff>=0)signoff++;offset+=line.length+1;
  }
  for(const m of text.matchAll(new RegExp('^(?:From|To|Cc):[ \\t]*["\']?('+sequence+')["\']?(?=[ \\t]*(?:<|$|,))','gmu'))) {
    const start=m.index+m[0].indexOf(m[1]);add(start,start+m[1].length,'nameHeader');
  }
  for(const m of text.matchAll(new RegExp('('+sequence+')[ \\t]+<([^<>\\s@]+)@[^<>\\s]+>','gu'))) {
    const name=foldName(m[1]).replace(/[^a-z]/g,''), local=foldName(m[2]).replace(/[^a-z]/g,'');
    if(name===local)add(m.index,m.index+m[1].length,'nameEmail');
  }
  const words=[...text.matchAll(tokens)];
  for(let i=0;i<words.length;i++){
    const first=words[i];if(!given.has(foldName(first[0])))continue;
    for(let n=2;n<=3&&i+n<=words.length;n++){
      const last=words[i+n-1];
      if(!/^[ \t]+$/u.test(text.slice(words[i+n-2].index+words[i+n-2][0].length,last.index)))break;
      if(surname.has(foldName(last[0])))add(first.index,last.index+last[0].length,'namePair');
    }
  }
  // Prefer complete names and attach short mentions only when the identity is unambiguous.
  found.sort((a,b)=>b.end-b.start-(a.end-a.start)||a.start-b.start);
  const accepted=[], used=new Uint8Array(text.length);
  for(const m of found){let overlaps=false;for(let i=m.start;i<m.end;i++)if(used[i]){overlaps=true;break;}if(overlaps)continue;used.fill(1,m.start,m.end);m.key=m.value.replace(/\s+/g,' ');accepted.push(m);}
  const aliases=new Map();
  for(const m of accepted){const parts=m.key.split(' ');if(parts.length<2)continue;for(const alias of [parts[0],parts.at(-1)]){const k=foldName(alias), prior=aliases.get(k);if(!prior)aliases.set(k,{key:m.key,start:m.start});else if(foldName(prior.key)!==foldName(m.key))prior.ambiguous=true;}}
  for(const m of accepted){const alias=aliases.get(foldName(m.value));if(alias&&!alias.ambiguous&&alias.start<m.start)m.key=alias.key;}
  for(const w of words){const alias=aliases.get(foldName(w[0]));if(!alias||alias.ambiguous||w.index<=alias.start||used[w.index])continue;const end=w.index+w[0].length;if(valid(w.index,end)){accepted.push({start:w.index,end,value:w[0],key:alias.key,category:'PERSON',rank:16,reason:'nameAlias'});used.fill(1,w.index,end);}}
  return accepted.sort((a,b)=>a.start-b.start);
}
