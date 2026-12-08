"use strict";
/* ===== Ma Maison — client OpenQiara (UI façon Qiara) ===== */
const LS = window.localStorage;
// Servie par la caméra (web app iPhone) : l'adresse est celle de la page.
const SERVED = /^https?:$/.test(location.protocol) && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname);
let BASE = LS.getItem("base") || (SERVED ? "http://" + location.hostname : "http://192.168.1.39");
let AUTH = LS.getItem("auth") || "";
const state = { status:null, alarm:null, sensors:[], codes:[], hist:[], recs:[], comp:null, histFilter:"all", recFilter:"all" };
let sse=null, hls=null, recHls=null, timerInt=null, feedTimer=null, pairPoll=null;

/* ---------- helpers ---------- */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const el=(t,c,h)=>{const e=document.createElement(t);if(c)e.className=c;if(h!=null)e.innerHTML=h;return e;};
function toast(m,err){const t=$("#toast");t.textContent=m;t.className=err?"show err":"show";clearTimeout(t._t);t._t=setTimeout(()=>t.className="",2600);}
function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));}
function ic(name){const i=window.ICONS&&window.ICONS[name];return i?`<svg class="ic-svg" viewBox="0 0 24 24" aria-hidden="true">${i}</svg>`:"";}
function applyIcons(root){(root||document).querySelectorAll("[data-ic]").forEach(e=>{e.innerHTML=ic(e.getAttribute("data-ic"));});}

async function api(method, path, body){
  const opt={method,headers:{}};
  if(AUTH)opt.headers.Authorization=AUTH;
  if(body!==undefined){opt.headers["Content-Type"]="application/json";opt.body=JSON.stringify(body);}
  let r;
  try{ r=await fetch(BASE+path,opt); }
  catch(e){ throw new Error("Caméra injoignable — Wi-Fi maison ou VPN requis"); }
  if(r.status===401){logout();throw new Error("Authentification refusée");}
  const txt=await r.text(); let data=null; try{data=txt?JSON.parse(txt):null;}catch(e){data=txt;}
  if(!r.ok)throw new Error((data&&data.error)||("Erreur "+r.status));
  return data;
}
function COMP(){return BASE.replace(/^(https?:\/\/[^/:]+).*/,"$1")+":8099";}
function getPass(){try{return atob((AUTH||"").replace(/^Basic\s*/,"")).split(":").slice(1).join(":");}catch(e){return "";}}
async function compApi(method,path,body){
  const opt={method,headers:{}};if(AUTH)opt.headers.Authorization=AUTH;
  if(body!==undefined){opt.headers["Content-Type"]="application/json";opt.body=JSON.stringify(body);}
  const r=await fetch(COMP()+path,opt);const t=await r.text();let d=null;try{d=t?JSON.parse(t):null;}catch(e){d=t;}
  if(!r.ok)throw new Error((d&&d.error)||("Erreur "+r.status));return d;
}

/* ---------- login ---------- */
async function doLogin(){
  const host=$("#lg-host").value.trim().replace(/\/+$/,"");const pass=$("#lg-pass").value;
  if(!host){$("#lg-msg").textContent="Adresse manquante";return;}
  BASE=host; AUTH=pass?("Basic "+btoa("admin:"+pass)):"";
  $("#lg-msg").textContent=""; $("#lg-go").innerHTML='<span class="spin"></span>';
  try{ await api("GET","/api/v1/status");
    LS.setItem("base",BASE);LS.setItem("auth",AUTH);
    $("#login").style.display="none";$("#app").hidden=false; boot();
  }catch(e){ $("#lg-msg").textContent=/refus|401/i.test(e.message)?"Mot de passe incorrect":("Connexion impossible — "+e.message); }
  finally{ $("#lg-go").textContent="Se connecter"; }
}
function logout(){
  LS.removeItem("auth");AUTH="";
  if(sse){sse.abort&&sse.abort();sse=null;} stopVideo();
  $("#app").hidden=true;$("#login").style.display="flex";$("#lg-pass").value="";$("#lg-msg").textContent="";
}

/* ---------- boot ---------- */
async function boot(){ $("#lg-host").blur(); goHome(); await refreshAll(); startSSE(); loadHomeFeed(); }
async function refreshAll(){
  try{
    const [st,al,se]=await Promise.all([api("GET","/api/v1/status"),api("GET","/api/v1/alarm"),api("GET","/api/v1/sensors")]);
    state.status=st;state.alarm=al;
    state.sensors=Array.isArray(se)?se:(se&&Array.isArray(se.sensors)?se.sensors:[]);
    renderHome();
  }catch(e){toast(e.message,true);}
}

/* ---------- nav stack ---------- */
let navStack=["s-home"];
function showScreen(id){
  $$(".scr").forEach(s=>s.classList.toggle("active",s.id===id));
  const dark=$("#"+id)&&$("#"+id).classList.contains("dark");
  const tc=$('meta[name=theme-color]'); if(tc)tc.setAttribute("content",dark?"#0b0b0e":"#ffffff");
  if(id!=="s-cam")stopVideo();
}
function go(id){ navStack.push(id); showScreen(id); onEnter(id); }
function back(){ if(navStack.length>1){navStack.pop();const id=navStack[navStack.length-1];showScreen(id);onEnter(id);} else goHome(); }
function goHome(){ navStack=["s-home"]; showScreen("s-home"); onEnter("s-home"); }
function onEnter(id){
  if(id==="s-home"){renderHome();loadHomeFeed();}
  else if(id==="s-cam"){camSeg("live");}
  else if(id==="s-objets")renderObjets();
  else if(id==="s-codes")loadCodes();
  else if(id==="s-alarm")loadCfg();
  else if(id==="s-notif")loadNotif();
  else if(id==="s-sched")loadSched();
  else if(id==="s-scenes")renderScenes();
  else if(id==="s-dash"){loadHomeFeed();renderDash();}
  else if(id==="s-general")loadGeneral();
}

/* ---------- alarm meta ---------- */
const ALARM_META={
  disarmed:{t:"Alarme désactivée",i:"shield-x",cls:"",sub:"Tout est au repos"},
  armed_away:{t:"Alarme activée",i:"shield-check",cls:"armed",sub:"Mode absence — capteurs actifs"},
  armed_night:{t:"Alarme activée — Nuit",i:"moon",cls:"armed",sub:"Mode nuit"},
  arming:{t:"Activation…",i:"hourglass",cls:"",sub:"Délai de sortie"},
  pending:{t:"Entrée détectée",i:"hourglass",cls:"",sub:"Désarme avant la fin du délai"},
  triggered:{t:"Intrusion détectée",i:"siren",cls:"trig",sub:"Alarme en cours"}
};
function fmtUptime(s){s=+s||0;const d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);return d?`${d}j ${h}h`:h?`${h}h ${m}min`:`${m}min`;}
function mmss(n){n=Math.max(0,n|0);return "00:"+String(n).padStart(2,"0");}

/* ---------- HOME ---------- */
function renderHome(){
  const a=state.alarm||{state:"disarmed"};const m=ALARM_META[a.state]||ALARM_META.disarmed;
  $("#heroState").textContent=m.t;
  $("#connSub").textContent=state.status?m.sub:"Hors ligne";
  $("#s-home").classList.toggle("triggered",a.state==="triggered");
  // notif card label
  // actions
  const box=$("#homeActions");box.innerHTML="";clearInterval(timerInt);
  const counting=(a.state==="arming"||a.state==="pending")&&a.timer_remaining;
  if(a.state==="disarmed"){
    const p=mkPill("activer","shield-x","",()=>openArmSheet());box.append(p);
  }else if(counting){
    const p=mkPill("Activation dans 00:00","hourglass","cancel",()=>cmdAlarm("disarm"));box.append(p);
    let rem=a.timer_remaining;const lab=p.querySelector(".pill-label");
    const tick=()=>{lab.textContent="Activation dans "+mmss(rem);if(rem--<=0)clearInterval(timerInt);};tick();timerInt=setInterval(tick,1000);
  }else if(a.state==="triggered"){
    const p=mkPill("Arrêter l'alarme","lock-open","alarm-stop",()=>cmdAlarm("disarm"));box.append(p);
  }else{ // armed
    const p=mkPill("désactiver","shield-check","armed",()=>cmdAlarm("disarm"));box.append(p);
  }
  renderAlerts();
  renderPlayBig();
}
function renderAlerts(){
  const w=$("#homeAlerts");if(!w)return;w.innerHTML="";
  const low=(state.sensors||[]).filter(s=>typeof s.battery==="number"&&s.battery>=0&&s.battery<=15&&!s._camera);
  if(low.length){const names=low.map(s=>s.label||styleOf(s).short).join(", ");
    w.append(el("div","lowbat",`${ic("battery-low")} Pile faible : ${esc(names)}`));}
  const off=(state.sensors||[]).filter(s=>!s.reachable);
  if(off.length){const names=off.map(s=>s.label||styleOf(s).short).join(", ");
    w.append(el("div","lowbat",`${ic("wifi-off")} Hors ligne : ${esc(names)}`));}
}
function mkPill(label,icon,cls,fn){
  const b=el("button","bigpill "+cls,`<span class="pill-knob">${ic(icon)}</span><span class="pill-label">${esc(label)}</span>`);
  b.onclick=fn;return b;
}
function openArmSheet(){
  let mode="arm_away";
  openSheet("Mode d'activation de l'alarme",`
    <div class="mode-choice">
      <div class="mode-opt on" data-m="arm_away"><span class="mo-ic">${ic("lock")}</span>Absence</div>
      <div class="mode-opt" data-m="arm_night"><span class="mo-ic">${ic("moon")}</span>Nuit</div>
    </div>
    <button class="btn primary" id="armGo">Activer</button>`);
  $$("#sheet .mode-opt").forEach(o=>o.onclick=()=>{mode=o.dataset.m;$$("#sheet .mode-opt").forEach(x=>x.classList.toggle("on",x===o));});
  $("#armGo").onclick=()=>{closeSheet();cmdAlarm(mode);};
}
async function cmdAlarm(action){
  try{ if(action!=="disarm")navigator.vibrate&&navigator.vibrate(20);
    const r=await api("POST","/api/v1/commands/alarm",{action});
    if(r&&r.state){state.alarm=Object.assign({},state.alarm,{state:r.state});}
    renderHome();
    toast(action==="disarm"?"Désarmée":"Activation lancée");
  }catch(e){toast(e.message,true);}
}

/* SOS -> sirène alarme */
async function sos(){
  if(!confirm("Déclencher le signal d'urgence (la sirène va hurler) ?"))return;
  try{await api("POST","/api/v1/commands/siren/alarm_test",{});toast("Signal d'urgence envoyé");}catch(e){toast(e.message,true);}
}

/* ---------- home feed + play ---------- */
const EVCOLOR=(ev)=>{const i=ev.icon||"",t=(ev.title||"").toLowerCase();
  if(i==="siren"||t.includes("intrusion")||t.includes("alarme !"))return"red";
  if(i==="shield-check"||t.includes("activée"))return"green";
  if(i==="shield-x"||t.includes("désactiv"))return"vio";return"";};
function evSplit(ev){ // title "Mouvement — Salon" -> {main, sub}
  const t=ev.title||"";const i=t.indexOf(" — ");
  if(i>0)return{main:t.slice(0,i),sub:t.slice(i+3)};
  if(/ ouvert| fermé/.test(t)){const w=t.split(" ");const last=w.pop();return{main:(last==="ouvert"?"Porte ouverte":"Porte fermée"),sub:w.join(" ")};}
  return{main:t,sub:""};
}
async function loadHomeFeed(){
  try{
    const [h,r]=await Promise.all([compApi("GET","/api/history?limit=20").catch(()=>[]),compApi("GET","/api/recordings").catch(()=>[])]);
    state.hist=Array.isArray(h)?h:[];state.recs=Array.isArray(r)?r:[];
  }catch(e){state.hist=[];state.recs=[];}
  const f=$("#homeFeed");f.innerHTML="";
  if(!state.hist.length){f.append(el("div","center",'<span class="muted">Aucun événement pour l\'instant</span>'));}
  state.hist.slice(0,3).forEach(ev=>{
    const s=evSplit(ev);const col=EVCOLOR(ev);
    const row=el("div","feed-row",`<div class="fic ${col}">${ic(ev.icon||"info")}</div>
      <div class="ftxt"><div class="fttl">${esc(s.main)}</div>${s.sub?`<div class="fsub">${esc(s.sub)}</div>`:""}</div>
      <div class="ftime">${histTime(ev.time)}</div>`);
    if(ev.rec)row.onclick=()=>playRec(ev.rec,s.main);
    f.append(row);
  });
  if(state.hist.length){const more=el("button","feed-more",`Voir tout l'historique ${ic("chevron-right")}`);more.onclick=()=>{go("s-cam");camSeg("hist");};f.append(more);}
  renderPlayBig();
}
function renderPlayBig(){
  const w=$("#playBigWrap");
  if(state.recs&&state.recs.length){w.hidden=false;$("#playBig").onclick=()=>playRec(state.recs[0].id,state.recs[0].trigger);}
  else w.hidden=true;
}

/* ---------- SSE ---------- */
async function startSSE(){
  if(sse)return;const ctrl=new AbortController();sse=ctrl;
  try{
    const r=await fetch(BASE+"/api/v1/events",{headers:AUTH?{Authorization:AUTH}:{},signal:ctrl.signal});
    const reader=r.body.getReader();const dec=new TextDecoder();let buf="";
    while(true){const {value,done}=await reader.read();if(done)break;buf+=dec.decode(value,{stream:true});
      let idx;while((idx=buf.indexOf("\n\n"))>=0){const chunk=buf.slice(0,idx);buf=buf.slice(idx+2);
        let ev="message",data="";chunk.split("\n").forEach(l=>{if(l.startsWith("event:"))ev=l.slice(6).trim();else if(l.startsWith("data:"))data+=l.slice(5).trim();});
        if(data)handleSSE(ev,data);}}
  }catch(e){}
  sse=null;if(!$("#app").hidden)setTimeout(startSSE,3000);
}
function handleSSE(ev,data){
  let d;try{d=JSON.parse(data);}catch(e){return;}
  if(ev==="status"){state.status=d;if($("#s-home").classList.contains("active"))$("#connSub").textContent=(ALARM_META[(state.alarm||{}).state]||ALARM_META.disarmed).sub;}
  else if(ev==="alarm"){state.alarm=d;renderHome();scheduleFeed();}
  else if(ev==="sensor"){mergeSensor(d);scheduleFeed();}
  else if(ev==="sensors")refreshAll();
}
function scheduleFeed(){clearTimeout(feedTimer);feedTimer=setTimeout(()=>{if($("#s-home").classList.contains("active"))loadHomeFeed();},1800);}
function mergeSensor(s){
  if(!Array.isArray(state.sensors))state.sensors=[];
  const i=state.sensors.findIndex(x=>x.id===s.id);
  if(i>=0)state.sensors[i]=Object.assign({},state.sensors[i],s);else state.sensors.push(s);
  if($("#s-objets").classList.contains("active"))renderObjets();
}

/* ---------- sensors meta ---------- */
function styleOf(s){const k=(s.type||s.type_name||"").toUpperCase();
  if(k.includes("DWS"))return{n:"Capteur d'ouverture",short:"Ouverture",i:"door-closed"};
  if(k.includes("PIR"))return{n:"Détecteur de mouvement",short:"Mouvement",i:"scan-eye"};
  if(k.includes("SRN"))return{n:"Sirène",short:"Sirène",i:"siren"};
  if(k.includes("KPD"))return{n:"Clavier",short:"Clavier",i:"keyboard"};
  return{n:"Capteur",short:"Capteur",i:"cpu"};}
function sigOf(s){ // {cls,label,icon}
  if(s._camera)return state.status?{cls:"ok",label:"Excellent",icon:"signal"}:{cls:"bad",label:"Hors ligne",icon:"wifi-off"};
  if(!s.reachable)return{cls:"bad",label:"Hors ligne",icon:"wifi-off"};
  if(typeof s.battery==="number"&&s.battery<=15)return{cls:"mid",label:"Pile faible",icon:"battery-low"};
  return{cls:"ok",label:"Excellent",icon:"signal"};}

/* ---------- OBJETS ---------- */
function objList(){
  const cam={_camera:true,label:"Caméra",tag:"Caméra principale"};
  const sensors=(state.sensors||[]).slice().sort((a,b)=>(a.type>b.type?1:-1));
  return [cam,...sensors];
}
function renderObjets(){
  const w=$("#objList");w.innerHTML="";
  objList().forEach(o=>{
    const d=o._camera?{n:"Caméra",short:"Caméra",i:"camera"}:styleOf(o);
    const name=o._camera?"Caméra":(o.label||d.short);
    const tag=o._camera?"Caméra principale":(d.short);
    const sig=sigOf(o);
    const row=el("button","obj-row",`
      <div class="obj-thumb">${ic(d.i)}</div>
      <div class="obj-mid">
        <div class="obj-name">${esc(name)}</div>
        <div class="obj-tags"><span class="obj-tag">${esc(tag)}</span></div>
        <div class="obj-sig ${sig.cls}">${ic(sig.icon)} ${sig.label}</div>
      </div>
      <span class="chev" style="color:var(--lt-mut)">${ic("chevron-right")}</span>`);
    row.onclick=()=>openDetail(o);
    w.append(row);
  });
}
function openDetail(o){
  const cam=!!o._camera;const d=cam?{n:"Caméra",i:"camera"}:styleOf(o);
  $("#detTitle").textContent=cam?"Caméra":(o.label||d.n);
  const sig=sigOf(o);
  const serial=cam?`N° de série<br>${esc((state.status&&state.status.uid)||"—")}<br>OS ${esc((state.status&&state.status.version)||"—")}`:("ID "+o.id);
  let stats=`
    <div class="det-stat"><div class="k">Connectivité radio</div><div class="v ${sig.cls}">${ic(sig.icon)} ${sig.label}</div></div>`;
  if(!cam&&typeof o.battery==="number"&&o.battery>=0&&o.battery<=100){
    const bc=o.battery<=15?"mid":"ok";stats+=`<div class="det-stat"><div class="k">Batterie</div><div class="v ${bc}">${ic(o.battery<=15?"battery-low":"battery")} ${o.battery}%</div></div>`;}
  if(typeof o.temperature==="number"){stats+=`<div class="det-stat"><div class="k">Température</div><div class="v temp">${ic("thermometer")} ${o.temperature}°C</div></div>`;}
  let links="";
  if(cam){
    links=`<button class="det-link" data-l="live"><span>Voir en direct</span><span class="chev">${ic("chevron-right")}</span></button>`;
  }else{
    const k=(o.type||"").toUpperCase();
    if(k.includes("PIR")||k.includes("DWS")){
      links+=`<button class="det-link" data-l="night"><span>Actif en mode nuit ${o.night_allowed?"✓":""}</span><span class="chev">${ic("moon")}</span></button>`;
      links+=`<button class="det-link" data-l="instant"><span>Déclenche sans délai ${o.instant?"✓":""}</span><span class="chev">${ic("zap")}</span></button>`;
    }
    if(k.includes("SRN"))links+=`<button class="det-link" data-l="siren"><span>Tester la sirène</span><span class="chev">${ic("chevron-right")}</span></button>`;
    links+=`<button class="det-link dang" data-l="del"><span>Retirer cet objet</span><span class="chev">${ic("trash-2")}</span></button>`;
  }
  $("#detBody").innerHTML=`
    <div class="det-hero">
      <div class="det-serial">${serial}</div>
      ${cam?"":'<button class="det-rename" id="detRename">Renommer</button>'}
      <div class="det-prod">${ic(d.i)}</div>
    </div>
    <div class="det-main"><h2>${esc(cam?"Caméra":(o.label||d.n))}</h2>${stats}</div>
    <div class="det-links">${links}</div>`;
  applyIcons($("#detBody"));
  go("s-detail");
  if(!cam){const rn=$("#detRename");if(rn)rn.onclick=()=>renameSensor(o);}
  $$("#detBody .det-link").forEach(b=>b.onclick=()=>detailAction(b.dataset.l,o));
}
async function detailAction(l,o){
  if(l==="live"){go("s-cam");startVideo();return;}
  if(l==="siren"){try{await api("POST","/api/v1/commands/siren/test",{});toast("Test envoyé");}catch(e){toast(e.message,true);}return;}
  if(l==="night"||l==="instant"){
    const body={};body[l==="night"?"night_allowed":"instant"]=!(l==="night"?o.night_allowed:o.instant);
    try{await api("PUT","/api/v1/sensors/"+o.id,body);Object.assign(o,body);openDetail(o);refreshAll();toast("Mis à jour");}catch(e){toast(e.message,true);}return;}
  if(l==="del"){if(!confirm("Retirer cet objet ?"))return;try{await api("DELETE","/api/v1/sensors/"+o.id);toast("Retiré");refreshAll();back();}catch(e){toast(e.message,true);}return;}
}
function renameSensor(o){
  openSheet("Renommer",`<label class="fld"><span class="lab">Nom de l'objet</span><input id="rn" value="${esc(o.label||"")}" placeholder="${esc(styleOf(o).n)}"></label>
    <button class="btn primary" id="rnGo" style="margin-top:12px">Enregistrer</button>`);
  $("#rnGo").onclick=async()=>{try{await api("PUT","/api/v1/sensors/"+o.id,{label:$("#rn").value.trim()});o.label=$("#rn").value.trim();closeSheet();toast("Renommé");openDetail(o);refreshAll();}catch(e){toast(e.message,true);}};
}

/* ---------- pairing ---------- */
function pairFlow(){
  openSheet("Ajouter un objet",`<p class="muted" style="font-size:13px;margin-top:0">Choisis le type, puis mets l'objet en mode appairage (retire/remets la pile ; appui long pour le clavier).</p>
    <div class="grid">${["DWS","PIR","SRN","KPD"].map(t=>{const d=styleOf({type:t});return `<button class="btn ghost" data-pt="${t}">${ic(d.i)} ${d.short}</button>`;}).join("")}</div>
    <div id="pairStatus" style="margin-top:14px"></div>`);
  $$("#sheet [data-pt]").forEach(b=>b.onclick=()=>startPair(b.dataset.pt));
}
async function startPair(type){
  const box=$("#pairStatus");box.innerHTML='<div class="center"><span class="spin"></span><span class="muted">Appairage… mets l\'objet en mode appairage</span></div>';
  try{const r=await api("POST","/api/v1/sensors/pair",{type});const session=r.session;let tries=0;
    pairPoll=setInterval(async()=>{tries++;
      try{const st=await api("GET","/api/v1/sensors/pair/"+session);
        if(st.done){clearInterval(pairPoll);box.innerHTML='<div class="center" style="color:var(--green)">✅ Objet appairé !</div>';toast("Appairé");refreshAll();setTimeout(closeSheet,1200);}}catch(e){}
      if(tries>40){clearInterval(pairPoll);api("DELETE","/api/v1/sensors/pair/"+session).catch(()=>{});box.innerHTML='<div class="center muted">Délai dépassé. Réessaie.</div>';}
    },1500);
  }catch(e){box.innerHTML='<div class="center" style="color:var(--red)">'+esc(e.message)+'</div>';}
}

/* ---------- codes ---------- */
async function loadCodes(){try{const r=await api("GET","/api/v1/kpd/codes");state.codes=(r&&r.codes)||[];}catch(e){state.codes=[];}renderCodes();}
function renderCodes(){
  const w=$("#codesList");w.innerHTML="";
  if(!state.codes.length)w.append(el("div","hint","Aucun code. Ajoutes-en un."));
  state.codes.forEach((c,i)=>{const row=el("div","listitem");
    row.innerHTML=`<input value="${esc(c.password||"")}" maxlength="4" inputmode="numeric" style="width:84px" data-ci="${i}" data-cf="password">
      <input value="${esc(c.label||"")}" placeholder="Nom (ex. Papa)" data-ci="${i}" data-cf="label" style="flex:1">
      <button class="btn ghost sm" data-del="${i}">${ic("trash-2")}</button>`;w.append(row);});
  $$("#codesList [data-del]").forEach(b=>b.onclick=()=>{state.codes.splice(+b.dataset.del,1);renderCodes();});
  $$("#codesList input").forEach(inp=>inp.oninput=()=>{state.codes[+inp.dataset.ci][inp.dataset.cf]=inp.value;});
  applyIcons(w);
}
async function saveCodes(){
  const codes=state.codes.filter(c=>c.password).map(c=>({password:String(c.password).trim(),label:(c.label||"").trim()}));
  for(const c of codes){if(!/^\d{4}$/.test(c.password)){toast("Chaque code = 4 chiffres",true);return;}}
  try{await api("PUT","/api/v1/kpd/codes",{codes});toast("Codes enregistrés");loadCodes();}catch(e){toast(e.message,true);}
}

/* ---------- alarm config ---------- */
async function loadCfg(){
  try{const c=await api("GET","/api/v1/config/alarm");
    $("#cfgMode").value=c.mode||"standalone";$("#cfgSounds").value=c.siren_sounds||"all";
    $("#cfgArming").value=c.arming_delay_seconds??60;$("#cfgPending").value=c.pending_delay_seconds??60;
    $("#cfgWail").value=c.wail_duration_seconds??300;$("#cfgShutter").value=c.shutter_follows||"none";}catch(e){}
}
async function saveAlarmCfg(){
  try{await api("PUT","/api/v1/config/alarm",{mode:$("#cfgMode").value,siren_sounds:$("#cfgSounds").value,
    arming_delay_seconds:+$("#cfgArming").value,pending_delay_seconds:+$("#cfgPending").value,
    wail_duration_seconds:+$("#cfgWail").value,shutter_follows:$("#cfgShutter").value});toast("Enregistré");}catch(e){toast(e.message,true);}
}

/* ---------- notifications ---------- */
async function loadComp(){try{state.comp=await compApi("GET","/api/config")||{};}catch(e){state.comp=null;}return state.comp;}
async function saveComp(patch){
  const base=state.comp||{};
  const full=Object.assign({ntfy_server:"https://ntfy.sh",ntfy_enabled:false,notify_motion:true,notify_door:true,notify_alarm:true,
    record_enabled:false,record_seconds:20,retain:50,schedules:[]},base,patch,{admin_pass:getPass()});
  await compApi("PUT","/api/config",full);
  state.comp=Object.assign({},full);delete state.comp.admin_pass;
}
async function loadNotif(){
  await loadComp();const c=state.comp;
  if(!c){setNotifCard(false);return;}
  $("#nEnabled").checked=!!c.ntfy_enabled;$("#nTopic").value=c.ntfy_topic||"";
  $("#nMotion").checked=c.notify_motion!==false;$("#nDoor").checked=c.notify_door!==false;$("#nAlarm").checked=c.notify_alarm!==false;
  $("#nRec").checked=!!c.record_enabled;$("#nRecSecs").value=c.record_seconds||20;
  $("#nSnap").checked=c.notify_snapshot!==false;$("#nActs").checked=c.notify_actions!==false;
  $("#nBat").checked=c.notify_battery!==false;$("#nBatLow").value=c.battery_low||20;$("#nOff").checked=c.notify_offline!==false;
  $("#nSum").checked=c.daily_summary!==false;$("#nSumAt").value=c.summary_time||"20:00";$("#nDiskMax").value=c.disk_max_pct||80;$("#nPriv").checked=!!c.privacy_shutter;
  setNotifCard(!!c.ntfy_enabled);
  try{const st=await compApi("GET","/api/status");$("#nDisk").textContent=st&&st.disk_pct!=null?"— carte SD utilisée à "+st.disk_pct+" %":"";$("#nShut").textContent=st&&st.shutter_closed!=null?(st.shutter_closed?"— cache actuellement fermé":"— cache actuellement ouvert"):"";}catch(e){$("#nDisk").textContent="";}
}
function setNotifCard(on){
  $("#notifIc").innerHTML=ic(on?"bell":"bell-off");
  $("#notifLabel").textContent=on?"Notifications activées":"Notifications désactivées";
}
async function saveNotif(){
  let topic=$("#nTopic").value.trim();
  if($("#nEnabled").checked&&!topic){topic="maison-"+Math.random().toString(36).slice(2,10);$("#nTopic").value=topic;}
  try{await saveComp({ntfy_topic:topic,ntfy_enabled:$("#nEnabled").checked,notify_motion:$("#nMotion").checked,
    notify_door:$("#nDoor").checked,notify_alarm:$("#nAlarm").checked,record_enabled:$("#nRec").checked,record_seconds:+$("#nRecSecs").value||20,
    notify_snapshot:$("#nSnap").checked,notify_actions:$("#nActs").checked,notify_battery:$("#nBat").checked,
    battery_low:+$("#nBatLow").value||20,notify_offline:$("#nOff").checked,daily_summary:$("#nSum").checked,
    summary_time:$("#nSumAt").value||"20:00",disk_max_pct:+$("#nDiskMax").value||80,privacy_shutter:$("#nPriv").checked});
    setNotifCard($("#nEnabled").checked);toast("Enregistré");}catch(e){toast("Compagnon injoignable — "+e.message,true);}
}

/* ---------- planification ---------- */
const DAYS=["Lun","Mar","Mer","Jeu","Ven","Sam","Dim"];const DAYN=[1,2,3,4,5,6,0]; // index->weekday(0=dim)
const SCHED_ACT={arm_away:"Activer — Absence",arm_night:"Activer — Nuit",disarm:"Désactiver",shutter_open:"Ouvrir le cache",shutter_close:"Fermer le cache"};
function daysLabel(days){if(!days||!days.length)return"Tous les jours";if(days.length===7)return"Tous les jours";
  return DAYN.map((wd,i)=>days.includes(wd)?DAYS[i]:null).filter(Boolean).join(" ");}
async function loadSched(){await loadComp();renderSched();}
function renderSched(){
  const w=$("#schedList");w.innerHTML="";const list=(state.comp&&state.comp.schedules)||[];
  if(!list.length){w.append(el("div","hint","Aucune programmation."));return;}
  list.forEach((s,i)=>{const row=el("div","sched-row",`
    <div class="sched-time">${esc(s.time||"--:--")}</div>
    <div class="sched-mid"><div class="sched-act">${esc(SCHED_ACT[s.action]||s.action)}</div><div class="sched-days">${esc(daysLabel(s.days))}</div></div>
    <label class="switch"><input type="checkbox" ${s.enabled?"checked":""}><i></i></label>`);
    row.querySelector("input").onchange=async e=>{list[i].enabled=e.target.checked;try{await saveComp({schedules:list});toast(e.target.checked?"Activée":"Désactivée");}catch(err){toast(err.message,true);}};
    row.querySelector(".sched-mid").onclick=()=>schedEditor(i);
    row.querySelector(".sched-time").onclick=()=>schedEditor(i);
    w.append(row);});
}
function schedEditor(idx){
  const list=(state.comp&&state.comp.schedules)||[];
  const s=idx>=0?list[idx]:{action:"arm_away",time:"22:00",days:[],enabled:true};
  openSheet(idx>=0?"Modifier la programmation":"Nouvelle programmation",`
    <label class="fld"><span class="lab">Action</span><select id="scAct">${Object.entries(SCHED_ACT).map(([k,v])=>`<option value="${k}" ${s.action===k?"selected":""}>${v}</option>`).join("")}</select></label>
    <label class="fld"><span class="lab">Heure</span><input id="scTime" type="time" value="${esc(s.time||"22:00")}"></label>
    <div class="fld"><span class="lab">Jours (aucun = tous les jours)</span><div class="daypick" id="scDays">${DAYS.map((d,i)=>`<button data-wd="${DAYN[i]}" class="${(s.days||[]).includes(DAYN[i])?"on":""}">${d}</button>`).join("")}</div></div>
    <button class="btn primary" id="scSave" style="margin-top:10px">Enregistrer</button>
    ${idx>=0?'<button class="btn ghost sm" id="scDel" style="margin-top:8px;width:100%">Supprimer</button>':''}`);
  $$("#scDays button").forEach(b=>b.onclick=()=>b.classList.toggle("on"));
  $("#scSave").onclick=async()=>{
    const days=$$("#scDays button.on").map(b=>+b.dataset.wd);
    const ns={action:$("#scAct").value,time:$("#scTime").value,days,enabled:s.enabled!==false};
    if(idx>=0)list[idx]=ns;else list.push(ns);
    try{await saveComp({schedules:list});closeSheet();renderSched();toast("Enregistré");}catch(e){toast(e.message,true);}
  };
  if(idx>=0)$("#scDel").onclick=async()=>{list.splice(idx,1);try{await saveComp({schedules:list});closeSheet();renderSched();toast("Supprimée");}catch(e){toast(e.message,true);}};
}
function ntfyHelp(){
  const topic=$("#nTopic").value.trim()||"(ton sujet)";
  openSheet("Recevoir les alertes",`<p style="font-size:14px;line-height:1.6">1. Installe l'appli <b>ntfy</b> (Play Store).<br>2. Ouvre-la → <b>＋</b> → <b>Subscribe to topic</b>.<br>3. Serveur <b>ntfy.sh</b>, sujet <b>${esc(topic)}</b>.<br>4. Reviens, active les notifications, teste.</p>
    <p class="muted" style="font-size:12px">Garde ce sujet secret.</p><button class="btn primary" id="hOpen">Ouvrir ntfy.sh</button>`);
  $("#hOpen").onclick=()=>window.open("https://ntfy.sh/"+encodeURIComponent($("#nTopic").value.trim()),"_blank");
}
async function testNotif(){try{await compApi("POST","/api/ntfy/test",{});toast("Notification de test envoyée");}catch(e){toast("Compagnon injoignable",true);}}
async function testSummary(){try{await compApi("POST","/api/summary/test",{});toast("Résumé envoyé");}catch(e){toast("Compagnon injoignable",true);}}

/* ---------- history / recordings ---------- */
function histTime(ts){const d=new Date(ts*1000),n=new Date();const sd=d.toDateString()===n.toDateString();
  return (sd?"":d.getDate()+"/"+(d.getMonth()+1)+" ")+String(d.getHours()).padStart(2,"0")+":"+String(d.getMinutes()).padStart(2,"0");}
function dayLabel(ts){const d=new Date(ts*1000),n=new Date();const y=new Date(n);y.setDate(n.getDate()-1);
  if(d.toDateString()===n.toDateString())return"Aujourd'hui";
  if(d.toDateString()===y.toDateString())return"Hier";
  return d.toLocaleDateString("fr-FR",{day:"numeric",month:"long",year:"numeric"});}
/* --- miniatures vidéo (frame grab client-side + cache + lazy) --- */
const thumbCache={};
function genThumb(id,cb){
  if(id in thumbCache){cb(thumbCache[id]);return;}
  let done=false,h=null;const v=document.createElement("video");v.muted=true;v.playsInline=true;v.preload="auto";
  v.style.cssText="position:fixed;width:2px;height:2px;opacity:0;pointer-events:none;left:-10px;top:-10px";document.body.appendChild(v);
  const finish=(d)=>{if(done)return;done=true;thumbCache[id]=d;cb(d);try{h&&h.destroy();}catch(e){}v.remove();};
  const grab=()=>{try{const c=document.createElement("canvas");c.width=v.videoWidth||320;c.height=v.videoHeight||240;
    c.getContext("2d").drawImage(v,0,0,c.width,c.height);finish(c.toDataURL("image/jpeg",0.55));}catch(e){finish(null);}};
  v.addEventListener("loadeddata",()=>{try{v.currentTime=Math.min(1,(v.duration||3)/3);}catch(e){grab();}});
  v.addEventListener("seeked",grab);
  v.addEventListener("error",()=>finish(null));
  setTimeout(()=>finish(null),9000);
  const url=COMP()+"/api/rec/"+id+"/index.m3u8";
  try{ if(window.Hls&&Hls.isSupported()){h=new Hls({xhrSetup:x=>{if(AUTH)x.setRequestHeader("Authorization",AUTH);}});h.loadSource(url);h.attachMedia(v);}
    else{v.src=url;} }catch(e){finish(null);}
}
const thumbObs=("IntersectionObserver"in window)?new IntersectionObserver(ents=>{ents.forEach(e=>{if(e.isIntersecting){const n=e.target;thumbObs.unobserve(n);
  genThumb(n.dataset.thumb,d=>{if(d){n.style.backgroundImage="url("+d+")";n.classList.add("has");}});}});},{rootMargin:"150px"}):null;
function lazyThumb(n){if(!n||!n.dataset.thumb)return;if(thumbObs)thumbObs.observe(n);else genThumb(n.dataset.thumb,d=>{if(d){n.style.backgroundImage="url("+d+")";n.classList.add("has");}});}

function evCat(ev){const i=ev.icon||"",t=(ev.title||"").toLowerCase();
  if(i==="scan-eye"||t.includes("mouvement"))return"motion";
  if(i.indexOf("door")===0||t.includes("ouvert")||t.includes("fermé")||t.includes("porte"))return"door";
  if(i==="siren"||i.indexOf("shield")===0||t.includes("alarme")||t.includes("intrusion"))return"alarm";
  return"other";}
async function loadHistoryPane(){
  const w=$("#histList");w.innerHTML='<div class="center"><span class="spin"></span></div>';
  try{let h=await compApi("GET","/api/history?limit=200");
    h=(h||[]).filter(ev=>state.histFilter==="all"||evCat(ev)===state.histFilter);
    if(!h.length){w.innerHTML='<div class="center"><span class="muted">Aucun événement</span></div>';return;}
    w.innerHTML="";let lastDay="";
    h.forEach(ev=>{const dl=dayLabel(ev.time);if(dl!==lastDay){lastDay=dl;w.append(el("div","hist-day",esc(dl)));}
      const s=evSplit(ev);const col=EVCOLOR(ev);
      const row=el("div","hist-row",`<div class="fic ${col}">${ic(ev.icon||"info")}</div>
        <div class="ftxt"><div class="fttl">${esc(s.main)}</div>${s.sub?`<div class="fsub">${esc(s.sub)}</div>`:""}</div>
        <div class="ftime">${histTime(ev.time)}</div>`);
      if(ev.rec)row.onclick=()=>playRec(ev.rec,s.main);w.append(row);
      if(ev.rec){const t=el("div","vthumb",`<div class="vplay">${ic("play")}</div><div class="vmeta">${esc(s.sub||s.main)} · ${histTime(ev.time)}</div>`);
        t.dataset.thumb=ev.rec;t.onclick=()=>playRec(ev.rec,s.main);w.append(t);lazyThumb(t);}
    });
  }catch(e){w.innerHTML='<div class="center"><span class="muted">Module non configuré (Réglages → Notifications).</span></div>';}
}
async function loadRecPane(){
  const w=$("#recList");w.innerHTML='<div class="center"><span class="spin"></span></div>';
  try{let r=await compApi("GET","/api/recordings");r=r||[];
    if(state.recFilter==="fav")r=r.filter(m=>m.fav);
    if(!r.length){w.innerHTML='<div class="center"><span class="muted">'+(state.recFilter==="fav"?"Aucun favori. Touche ★ sur un clip.":"Aucun enregistrement. Active « Enregistrer les clips ».")+'</span></div>';return;}
    w.innerHTML="";
    r.forEach(m=>{const card=el("div","rec-card",`<div class="rec-thumb">${ic("play")}</div>
      <div class="ftxt"><div class="fttl">${esc(m.trigger||"Clip")}</div><div class="fsub">${histTime(m.time)}</div></div>
      <button class="rec-fav ${m.fav?"on":""}">${ic("circle-check")}</button>
      <button class="del">${ic("trash-2")}</button>`);
      const th=card.querySelector(".rec-thumb");th.dataset.thumb=m.id;lazyThumb(th);
      card.querySelector(".ftxt").onclick=()=>playRec(m.id,m.trigger);
      th.onclick=()=>playRec(m.id,m.trigger);
      const fav=card.querySelector(".rec-fav");fav.innerHTML=m.fav?"★":"☆";fav.style.fontSize="20px";
      fav.onclick=async e=>{e.stopPropagation();const nf=!m.fav;try{await compApi("POST","/api/recordings/fav?id="+encodeURIComponent(m.id)+"&fav="+(nf?1:0),{});m.fav=nf;fav.classList.toggle("on",nf);fav.innerHTML=nf?"★":"☆";toast(nf?"Ajouté aux favoris":"Retiré");}catch(err){toast(err.message,true);}};
      card.querySelector(".del").onclick=e=>{e.stopPropagation();delRec(m.id);};
      w.append(card);});
  }catch(e){w.innerHTML='<div class="center"><span class="muted">Module non configuré (Réglages → Notifications).</span></div>';}
}

/* ---------- scènes ---------- */
const SCENES=[
  {id:"away",ic:"lock",cls:"away",name:"Je pars",desc:"Arme en absence + enregistrements on",acts:[{t:"alarm",a:"arm_away"},{t:"comp",a:{record_enabled:true,ntfy_enabled:true}}]},
  {id:"night",ic:"moon",cls:"night",name:"Bonne nuit",desc:"Arme en mode nuit + cache fermé",acts:[{t:"alarm",a:"arm_night"},{t:"shutter",a:false}]},
  {id:"home",ic:"house",cls:"home",name:"Je rentre",desc:"Désarme + cache ouvert",acts:[{t:"alarm",a:"disarm"},{t:"shutter",a:true}]},
  {id:"vac",ic:"shield-check",cls:"vac",name:"Vacances",desc:"Absence + enregistrements + alertes max",acts:[{t:"alarm",a:"arm_away"},{t:"shutter",a:true},{t:"comp",a:{record_enabled:true,ntfy_enabled:true,notify_motion:true,notify_door:true,notify_alarm:true}}]}
];
function renderScenes(){
  const w=$("#sceneList");w.innerHTML="";
  SCENES.forEach(s=>{const b=el("button","scene-btn",`<span class="scene-ic ${s.cls}">${ic(s.ic)}</span>
    <span class="scene-tx"><span class="scene-name">${esc(s.name)}</span><span class="scene-desc">${esc(s.desc)}</span></span>`);
    b.onclick=()=>runScene(s);w.append(b);});
  applyIcons(w);
}
async function runScene(s){
  try{
    for(const act of s.acts){
      if(act.t==="alarm")await api("POST","/api/v1/commands/alarm",{action:act.a});
      else if(act.t==="shutter")await api("POST","/api/v1/commands/shutter",{open:act.a});
      else if(act.t==="comp"){await loadComp();await saveComp(act.a);}
    }
    toast("Scène « "+s.name+" » appliquée");refreshAll();
  }catch(e){toast(e.message,true);}
}

/* ---------- tableau de bord ---------- */
async function renderDash(){
  const w=$("#dashBody");w.innerHTML='<div class="center"><span class="spin"></span></div>';
  let h=[];try{h=await compApi("GET","/api/history?limit=500")||[];}catch(e){}
  const recs=state.recs||[];
  const now=new Date();const days=[];
  for(let i=6;i>=0;i--){const d=new Date(now);d.setDate(now.getDate()-i);d.setHours(0,0,0,0);days.push({d,n:0,lab:["D","L","M","M","J","V","S"][d.getDay()]});}
  let cMot=0,cDoor=0,cAlarm=0,lastTrig=null;
  h.forEach(ev=>{const t=new Date(ev.time*1000);const c=evCat(ev);
    days.forEach(x=>{if(t>=x.d&&t<new Date(x.d.getTime()+86400000))x.n++;});
    if(c==="motion")cMot++;else if(c==="door")cDoor++;else if(c==="alarm"){cAlarm++;if((ev.title||"").toLowerCase().includes("activ")===false&&!lastTrig&&((ev.icon==="siren")||(ev.title||"").toLowerCase().includes("intrusion")))lastTrig=ev.time;}});
  const max=Math.max(1,...days.map(x=>x.n));
  w.innerHTML=`
    <div class="dash-cards">
      <div class="dash-card"><div class="n">${h.length}</div><div class="l">Événements (total)</div></div>
      <div class="dash-card"><div class="n">${recs.length}</div><div class="l">Clips enregistrés</div></div>
    </div>
    <div class="dash-sec">7 derniers jours</div>
    <div class="bars">${days.map(x=>`<div class="bar-col"><div class="bar-val">${x.n||""}</div><div class="bar-fill" style="height:${Math.round(x.n/max*100)}%"></div><div class="bar-lab">${x.lab}</div></div>`).join("")}</div>
    <div class="dash-sec" style="margin-top:20px">Par type</div>
    <div class="dash-line"><span class="k">${ic("scan-eye")} Mouvements</span><b>${cMot}</b></div>
    <div class="dash-line"><span class="k">${ic("door-open")} Ouvertures</span><b>${cDoor}</b></div>
    <div class="dash-line"><span class="k">${ic("siren")} Alarmes</span><b>${cAlarm}</b></div>
    <div class="dash-line"><span class="k">${ic("radio-tower")} Capteurs en ligne</span><b>${(state.sensors||[]).filter(s=>s.reachable).length}/${(state.sensors||[]).length}</b></div>`;
  applyIcons(w);
}
function playRec(id,title){
  openSheet(title||"Enregistrement",`<div class="videowrap sheetvid"><video id="recVid" playsinline controls autoplay></video></div>
    <button class="btn ghost sm" id="recShare" style="width:100%;margin-top:12px"><span data-ic="download"></span> Partager / Télécharger</button>`);
  applyIcons($("#sheet"));
  $("#recShare").onclick=()=>shareClip(id);
  const v=$("#recVid");const url=COMP()+"/api/rec/"+id+"/index.m3u8";
  if(window.Hls&&Hls.isSupported()){recHls=new Hls({xhrSetup:x=>{if(AUTH)x.setRequestHeader("Authorization",AUTH);}});recHls.loadSource(url);recHls.attachMedia(v);v.play().catch(()=>{});}
  else if(v.canPlayType("application/vnd.apple.mpegurl")){v.src=url;}
}
async function delRec(id){if(!confirm("Supprimer cet enregistrement ?"))return;try{await compApi("POST","/api/recordings/delete?id="+encodeURIComponent(id),{});toast("Supprimé");loadRecPane();}catch(e){toast(e.message,true);}}

/* ---------- camera ---------- */
function camSeg(k){
  $$("#s-cam .seg-b").forEach(b=>b.classList.toggle("active",b.dataset.seg===k));
  ["live","rec","hist"].forEach(z=>{const p=$("#pane-"+z);if(p)p.hidden=(z!==k);});
  if(k!=="live")stopVideo();
  if(k==="rec")loadRecPane();
  if(k==="hist")loadHistoryPane();
}
function streamUrl(){return BASE+"/stream/HLS_TEST.m3u8";}
async function startVideo(){
  const v=$("#video");$("#vover").style.display="none";$("#liveBadge").hidden=false;$("#liveRoom").hidden=false;
  $("#camPlay").innerHTML=ic("pause");
  try{await api("POST","/api/v1/commands/stream/start");}catch(e){}
  const url=streamUrl();
  if(window.Hls&&Hls.isSupported()){stopHls();
    hls=new Hls({xhrSetup:x=>{if(AUTH)x.setRequestHeader("Authorization",AUTH);},lowLatencyMode:true,liveSyncDurationCount:3});
    hls.loadSource(url);hls.attachMedia(v);
    hls.on(Hls.Events.MANIFEST_PARSED,()=>v.play().catch(()=>{}));
    hls.on(Hls.Events.ERROR,(e,data)=>{if(data.fatal){$("#vover").style.display="grid";$("#vover").innerHTML='<span class="muted">Flux indisponible — réessaie</span>';$("#liveBadge").hidden=true;$("#camPlay").innerHTML=ic("play");}});
  }else if(v.canPlayType("application/vnd.apple.mpegurl")){v.src=url;v.play().catch(()=>{});}
}
function stopHls(){if(hls){hls.destroy();hls=null;}}
function stopVideo(){stopHls();const v=$("#video");if(v){v.pause();v.removeAttribute("src");v.load&&v.load();}
  const lb=$("#liveBadge");if(lb)lb.hidden=true;const lr=$("#liveRoom");if(lr)lr.hidden=true;
  const cp=$("#camPlay");if(cp)cp.innerHTML=ic("play");const vo=$("#vover");if(vo){vo.style.display="grid";vo.innerHTML='<span class="muted">Appuie sur lecture pour le direct</span>';}}
function toggleVideo(){ if(hls||($("#video").src)){stopVideo();}else startVideo(); }
let shutterOpen=true;
async function toggleShutter(){shutterOpen=!shutterOpen;try{await api("POST","/api/v1/commands/shutter",{open:shutterOpen});$("#camShutter").innerHTML=ic(shutterOpen?"eye":"eye-off");toast(shutterOpen?"Cache ouvert":"Cache fermé");}catch(e){toast(e.message,true);}}
function toggleAudio(){const v=$("#video");v.muted=!v.muted;$("#camAudioBtn").classList.toggle("on",!v.muted);$("#camAudioBtn").innerHTML=ic(v.muted?"bell-off":"bell");}
function snapshot(){
  const v=$("#video");
  if(!v.videoWidth){toast("Démarre d'abord le direct",true);return;}
  const c=document.createElement("canvas");c.width=v.videoWidth;c.height=v.videoHeight;
  try{c.getContext("2d").drawImage(v,0,0);}catch(e){toast("Capture impossible",true);return;}
  c.toBlob(blob=>{ if(!blob){toast("Capture impossible",true);return;} const url=URL.createObjectURL(blob);
    openSheet("Photo",`<img class="snap-img" src="${url}"><button class="btn primary" id="snShare" style="margin-top:12px"><span data-ic="download"></span> Partager / Enregistrer</button>`);
    applyIcons($("#sheet"));
    $("#snShare").onclick=async()=>{const file=new File([blob],"photo-maison.jpg",{type:"image/jpeg"});
      if(navigator.canShare&&navigator.canShare({files:[file]})){try{await navigator.share({files:[file]});}catch(e){}}
      else{const a=document.createElement("a");a.href=url;a.download="photo-maison.jpg";a.click();}};
  },"image/jpeg",0.9);
}
async function manualRecord(){try{await compApi("POST","/api/record",{});toast("Enregistrement lancé (~20 s)");}catch(e){toast("Compagnon injoignable",true);}}
async function shareClip(id){
  toast("Préparation du clip…");
  try{const r=await fetch(COMP()+"/api/rec/"+encodeURIComponent(id)+"/download",{headers:AUTH?{Authorization:AUTH}:{}});
    if(!r.ok)throw 0;const blob=await r.blob();const file=new File([blob],"clip-"+id+".ts",{type:"video/mp2t"});const url=URL.createObjectURL(blob);
    if(navigator.canShare&&navigator.canShare({files:[file]})){try{await navigator.share({files:[file],title:"Enregistrement"});}catch(e){}}
    else{const a=document.createElement("a");a.href=url;a.download="clip-"+id+".ts";a.click();}
  }catch(e){toast("Échec du partage",true);}
}

/* ---------- general ---------- */
async function loadGeneral(){
  try{const u=await api("GET","/api/v1/update");$("#sysVer").textContent=u.current||(state.status&&state.status.version)||"—";}
  catch(e){$("#sysVer").textContent=(state.status&&state.status.version)||"—";}
}
function changePass(){
  openSheet("Changer le mot de passe",`<label class="fld"><span class="lab">Nouveau mot de passe (8 car. min.)</span><input id="np" type="password"></label>
    <label class="fld"><span class="lab">Confirmer</span><input id="np2" type="password"></label>
    <button class="btn primary" id="npgo" style="margin-top:12px">Enregistrer</button>`);
  $("#npgo").onclick=async()=>{const a=$("#np").value,b=$("#np2").value;
    if(a.length<8){toast("8 caractères minimum",true);return;}if(a!==b){toast("Les mots de passe diffèrent",true);return;}
    try{await api("PUT","/api/v1/config/admin",{password:a});AUTH="Basic "+btoa("admin:"+a);LS.setItem("auth",AUTH);closeSheet();toast("Mot de passe modifié");}catch(e){toast(e.message,true);}};
}
async function checkUpdate(){toast("Vérification…");
  try{const u=await api("GET","/api/v1/update");
    if(u.update_needed){openSheet("Mise à jour disponible",`<p>Actuelle : <b>${esc(u.current)}</b><br>Nouvelle : <b>${esc(u.latest)}</b></p>
      <button class="btn primary" id="doUp" style="margin-top:10px">Installer</button><p class="muted" style="font-size:12px;margin-top:8px">La caméra redémarrera (alarme désarmée requise).</p>`);
      $("#doUp").onclick=async()=>{try{await api("POST","/api/v1/commands/update/install",{});closeSheet();toast("Installation lancée…");}catch(e){toast(e.message,true);}};}
    else toast("Déjà à jour ("+esc(u.current)+")");
  }catch(e){toast(e.message,true);}
}
async function reboot(){if(!confirm("Redémarrer la caméra ? (~1-2 min)"))return;try{await api("POST","/api/v1/commands/reboot",{});toast("Redémarrage…");}catch(e){toast(e.message,true);}}

/* ---------- modal ---------- */
function openSheet(title,html){$("#sheet").innerHTML=`<h3>${esc(title)}</h3>`+html;applyIcons($("#sheet"));$("#modal").classList.add("show");}
function closeSheet(){$("#modal").classList.remove("show");if(pairPoll)clearInterval(pairPoll);if(recHls){recHls.destroy();recHls=null;}}

/* ---------- wire ---------- */
function wire(){
  $("#lg-go").onclick=doLogin;
  $("#lg-pass").addEventListener("keydown",e=>{if(e.key==="Enter")doLogin();});
  $("#modal").addEventListener("click",e=>{if(e.target.id==="modal")closeSheet();});
  $("#btnMenu").onclick=()=>go("s-set");
  $("#btnSOS").onclick=sos;
  $("#cardNotif").onclick=()=>go("s-notif");
  $("#cardCam").onclick=()=>{go("s-cam");startVideo();};
  $$("[data-nav]").forEach(b=>{const n=b.getAttribute("data-nav");b.onclick=()=>{if(n==="home")goHome();else back();};});
  $$("[data-go]").forEach(b=>b.onclick=()=>go(b.getAttribute("data-go")));
  $$("#s-cam .seg-b").forEach(b=>b.onclick=()=>camSeg(b.dataset.seg));
  $("#camPlay").onclick=toggleVideo;
  $("#camFull").onclick=()=>{const v=$("#video");(v.requestFullscreen||v.webkitEnterFullscreen||function(){}).call(v);};
  $("#camShutter").onclick=toggleShutter;
  $("#camAudioBtn").onclick=toggleAudio;
  $("#camSnap").onclick=snapshot;
  $("#camRec").onclick=manualRecord;
  $("#btnAddSched").onclick=()=>schedEditor(-1);
  $$("#recFilter .fchip").forEach(b=>b.onclick=()=>{state.recFilter=b.dataset.rf;$$("#recFilter .fchip").forEach(x=>x.classList.toggle("active",x===b));loadRecPane();});
  $$("#histFilter .fchip").forEach(b=>b.onclick=()=>{
    const f=b.dataset.f;
    if(f==="clear"){if(!confirm("Effacer tout l'historique ?"))return;compApi("POST","/api/history/clear",{}).then(()=>{toast("Historique effacé");loadHistoryPane();}).catch(()=>toast("Échec",true));return;}
    state.histFilter=f;$$("#histFilter .fchip").forEach(x=>x.classList.toggle("active",x===b));loadHistoryPane();
  });
  $("#btnAddObj").onclick=pairFlow;
  $("#btnAddCode").onclick=()=>{if(state.codes.length>=10){toast("10 codes max",true);return;}state.codes.push({password:"",label:""});renderCodes();};
  $("#btnSaveCodes").onclick=saveCodes;
  $("#btnSaveAlarm").onclick=saveAlarmCfg;
  $("#nGen").onclick=()=>{$("#nTopic").value="maison-"+Math.random().toString(36).slice(2,10);};
  $("#nSave").onclick=saveNotif;$("#nTest").onclick=testNotif;$("#nSumTest").onclick=testSummary;$("#nHelp").onclick=ntfyHelp;
  $("#btnSirenTest").onclick=async()=>{try{await api("POST","/api/v1/commands/siren/test",{});toast("Test envoyé");}catch(e){toast(e.message,true);}};
  $("#btnSirenAlarm").onclick=async()=>{if(!confirm("Son d'alarme (fort) ?"))return;try{await api("POST","/api/v1/commands/siren/alarm_test",{});toast("Test alarme");}catch(e){toast(e.message,true);}};
  $("#btnUpdate").onclick=checkUpdate;$("#btnPass").onclick=changePass;$("#btnReboot").onclick=reboot;$("#btnLogout").onclick=logout;
  applyIcons(document);
}

/* ---------- start ---------- */
wire();
if(AUTH){$("#lg-host").value=BASE;$("#login").style.display="none";$("#app").hidden=false;boot();}
else $("#lg-host").value=BASE;
