import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.ts';
import { addUser, checkPin } from '../src/auth.ts';
import { demoState, richDemoState, seedRichDemo } from '../src/demo.ts';
import { createGame, gameView, loadGame, setPhase as guardedSetPhase, PhaseChangeBlocked, setRoleFlags, submitAction, setResponse, enablePower, advanceRound, actionKey, navigate, jumpToRevision, postMessage, readMessages, markRead, recordDeath, setNotes, confirmKill, recordDayOutcome, parseState, setLiveGame, liveGameId, listGames, setPublicRoleNames } from '../src/game.ts';
import { broadcast, startCountdown, stopCountdown } from '../src/broadcast.ts';
import { gameLog } from '../src/log.ts';
import { createApp } from '../src/app.ts';
import type { User } from '../src/contracts.ts';
import { setupData, saveLibrary, deleteLibrary, savePartyTemplate, createRoster, addRosterPlayer, updatePlayer, prepareGame, changeAssignment, approvePreparation, resetPreparation } from '../src/setup.ts';
import { seedLibrary } from '../src/setup-seed.ts';
import { markChecked, arrivals, openLobby, setArrivalActive, ownCheckIn, savePhoto, photoBytes } from '../src/checkin.ts';
import sharp from 'sharp';
import { phaseReadiness } from '../src/readiness.ts';

// Existing history/auth scenarios deliberately move past incomplete phases.
// Exercise the same explicit acknowledgement that GM now uses in the UI.
function setPhase(...args:Parameters<typeof guardedSetPhase>){try{return guardedSetPhase(...args);}catch(e){if(!(e instanceof PhaseChangeBlocked))throw e;return guardedSetPhase(args[0],args[1],args[2],args[3],{overrideToken:e.guard.token});}}

function fixture(path=':memory:',size=8) {
  const store=new Store(path); const gm=addUser(store,'GM','2468',true); const state=demoState(store,size); const id=createGame(store,gm,'Test','test',state);setLiveGame(store,gm,id);
  const player=(i:number):User=>({id:state.roles[i]!.userId,name:state.roles[i]!.player,admin:false});
  return {store,gm,state,id,player};
}

test('fasbyte skyddas på servern, visar rätt återstående arbete och tillåter bara en aktuell uttrycklig bekräftelse',()=>{
  const f=fixture();try{
    guardedSetPhase(f.store,f.id,f.gm,1);let guard:PhaseChangeBlocked['guard']|undefined;
    const before=loadGame(f.store,f.id).revision.id;
    try{guardedSetPhase(f.store,f.id,f.gm,2);}catch(e){assert.ok(e instanceof PhaseChangeBlocked);guard=e.guard;}
    assert.ok(guard);assert.equal(guard.kind,'actions');assert.equal(guard.missingCount,6);
    assert.throws(()=>guardedSetPhase(f.store,f.id,f.gm,3),(e:unknown)=>e instanceof PhaseChangeBlocked&&e.guard.kind==='mixed','Att hoppa direkt till morgon får inte kringgå saknade GM-besked');
    assert.ok(!guard.pending.some(r=>r.roleId===f.state.roles[4]!.id||r.roleId===f.state.roles[7]!.id));
    assert.equal(loadGame(f.store,f.id).revision.id,before);assert.equal(loadGame(f.store,f.id).state.rounds[0]!.phase,1);
    const first=f.state.roles[0]!;submitAction(f.store,f.id,f.player(0),first.id,first.powers[0]!.id,'Ingen',null);
    assert.throws(()=>guardedSetPhase(f.store,f.id,f.gm,2,{overrideToken:guard!.token}),PhaseChangeBlocked,'Bekräftelse av en gammal lista får inte användas');
    for(const role of gameView(f.store,f.id,f.gm).roles)for(const p of role.powers){
      if(!p.enabled||p.type==='None'||p.action?.value)continue;
      submitAction(f.store,f.id,{id:role.userId,name:role.player,admin:false},role.id,p.id,p.type==='Yes/No'?'Ja':p.type==='Text'?'Text':'Ingen',null);
    }
    assert.equal(phaseReadiness(1,gameView(f.store,f.id,f.gm).roles)!.missingCount,0);
    guardedSetPhase(f.store,f.id,f.gm,2);
    assert.throws(()=>guardedSetPhase(f.store,f.id,f.gm,3),PhaseChangeBlocked);
    for(const role of gameView(f.store,f.id,f.gm).roles)for(const p of role.powers){
      if(!p.enabled||!p.gmResponse||(p.type!=='None'&&!p.action?.value))continue;
      setResponse(f.store,f.id,f.gm,role.id,p.id,'Besked',p.action?.value??null);
    }
    assert.equal(phaseReadiness(2,gameView(f.store,f.id,f.gm).roles)!.missingCount,0);guardedSetPhase(f.store,f.id,f.gm,3);
    guardedSetPhase(f.store,f.id,f.gm,1);
    // Remove a response by resubmitting a text choice, then deliberately acknowledge the new guard.
    const text=f.state.roles[6]!;submitAction(f.store,f.id,f.player(6),text.id,text.powers[0]!.id,'Nytt val',null);guardedSetPhase(f.store,f.id,f.gm,2);
    try{guardedSetPhase(f.store,f.id,f.gm,3);}catch(e){assert.ok(e instanceof PhaseChangeBlocked);guard=e.guard;}
    guardedSetPhase(f.store,f.id,f.gm,3,{overrideToken:guard!.token,expectedPhase:2});
    assert.ok(gameLog(f.store,f.id,f.gm).some(e=>e.label.includes('GM gick vidare trots saknade besked')));
  }finally{f.store.close();}
});

test('Morgonanteckningar gäller även levande spelare, är GM-hemliga och bevaras per dygn och vid tidsresor',()=>{
  const f=fixture();try{
    const role=f.state.roles[2]!;setRoleFlags(f.store,f.id,f.gm,role.id,{morningNotes:'HEMLIGT: leriga tasspår vid floden'});
    let view=gameView(f.store,f.id,f.gm);assert.equal(view.roles[2]!.alive,true);assert.equal(view.roles[2]!.morningNotes,'HEMLIGT: leriga tasspår vid floden');
    assert.ok(!JSON.stringify(gameView(f.store,f.id,f.player(2))).includes('HEMLIGT'));
    setPhase(f.store,f.id,f.gm,3);const before=loadGame(f.store,f.id).revision.id;advanceRound(f.store,f.id,f.gm);const after=loadGame(f.store,f.id).revision.id;
    assert.equal(gameView(f.store,f.id,f.gm).roles[2]!.morningNotes,'');assert.equal(gameView(f.store,f.id,f.gm,1).roles[2]!.morningNotes,'HEMLIGT: leriga tasspår vid floden');
    navigate(f.store,f.id,f.gm,'back',after);view=gameView(f.store,f.id,f.gm);assert.equal(view.roles[2]!.morningNotes,'HEMLIGT: leriga tasspår vid floden');
    navigate(f.store,f.id,f.gm,'forward',before);assert.equal(gameView(f.store,f.id,f.gm).roles[2]!.morningNotes,'');
    assert.ok(gameLog(f.store,f.id,f.gm).some(e=>e.details.some(d=>d.includes('Morgonanteckning')&&d.includes('leriga tasspår'))));
  }finally{f.store.close();}
});

test('flera förmågor och fyra grupper: gruppval påverkar bara rätt grupp och seed bevarar testpartiet',()=>{
  const f=fixture();try{
    const id=createGame(f.store,f.gm,'Flera förmågor','test',richDemoState(f.store));
    const initial=gameView(f.store,id,f.gm);
    assert.equal(new Set(initial.roles.map(r=>r.team)).size,4);
    assert.ok(initial.roles.every(r=>r.powers.length>=2));assert.ok(initial.roles.some(r=>r.powers.length===3));
    assert.equal(initial.rooms.filter(r=>r.kind==='group').length,3);
    const river=initial.roles.filter(r=>r.team==='Flodklanen');const actor=river[0]!;const power=actor.powers[0]!;
    const otherGroupsBefore=initial.roles.filter(r=>r.team!=='Flodklanen').map(r=>r.powers.map(p=>p.action));
    const individualBefore=actor.powers[1]!.action;
    submitAction(f.store,id,{id:actor.userId,name:actor.player,admin:false},actor.id,power.id,'Ingen',null);
    const updated=gameView(f.store,id,f.gm);
    assert.ok(updated.roles.filter(r=>r.team==='Flodklanen').every(r=>r.powers[0]!.action!.value==='Ingen'&&r.powers[0]!.action!.executorId===actor.id));
    assert.deepEqual(updated.roles.filter(r=>r.team!=='Flodklanen').map(r=>r.powers.map(p=>p.action)),otherGroupsBefore);
    assert.deepEqual(updated.roles.find(r=>r.id===actor.id)!.powers[1]!.action,individualBefore);
    const seeded=seedRichDemo(f.store);setNotes(f.store,seeded,f.gm,'Behåll mina anteckningar');
    assert.equal(seedRichDemo(f.store),seeded);assert.equal(gameView(f.store,seeded,f.gm).notes,'Behåll mina anteckningar');
  }finally{f.store.close();}
});

test('player-kill kräver GM-bekräftelse och bevarar exakt utförare, förmåga och historiksteg',()=>{
  const f=fixture();try{
    const [first,second,target,other]=f.state.roles;setPhase(f.store,f.id,f.gm,1);
    submitAction(f.store,f.id,f.player(0),first!.id,first!.powers[0]!.id,'',target!.id);
    assert.equal(gameView(f.store,f.id,f.gm).roles[2]!.alive,true,'Inlämning får aldrig döda automatiskt');
    assert.throws(()=>confirmKill(f.store,f.id,f.player(0),{targetRoleId:target!.id,actorRoleId:first!.id,powerId:first!.powers[0]!.id}));
    submitAction(f.store,f.id,f.player(1),second!.id,second!.powers[0]!.id,'',target!.id);
    assert.throws(()=>confirmKill(f.store,f.id,f.gm,{targetRoleId:target!.id,actorRoleId:first!.id,powerId:first!.powers[0]!.id}),'Ändrad grupputförare får inte tillskrivas fel spelare');
    submitAction(f.store,f.id,f.player(2),target!.id,target!.powers[0]!.id,'',other!.id);
    assert.throws(()=>confirmKill(f.store,f.id,f.gm,{targetRoleId:other!.id,actorRoleId:target!.id,powerId:target!.powers[0]!.id}),'player-other är inte dödande');
    const sourceRevision=loadGame(f.store,f.id).revision.id;
    confirmKill(f.store,f.id,f.gm,{targetRoleId:target!.id,actorRoleId:second!.id,powerId:second!.powers[0]!.id});
    const confirmed=gameView(f.store,f.id,f.gm);const death=confirmed.morning[0]!;
    assert.equal(confirmed.roles[2]!.alive,false);assert.equal(death.reason,'Nattens jakt');assert.equal(death.source!.actorPlayer,second!.player);assert.equal(death.source!.sourceRevision,sourceRevision);
    submitAction(f.store,f.id,f.player(1),second!.id,second!.powers[0]!.id,'',other!.id);
    recordDeath(f.store,f.id,f.gm,{roleId:target!.id,cause:'night',clue:'Fjädrar låg på marken.'});
    assert.deepEqual(gameView(f.store,f.id,f.gm).morning[0]!.source,death.source,'Ny handling eller redigerad ledtråd får inte skriva om dödsorsaken');
    assert.ok(gameLog(f.store,f.id,f.gm).some(e=>e.details.some(d=>d.includes(`Utförare: ${second!.player}`)&&d.includes('Nattens jakt'))));
    jumpToRevision(f.store,f.id,f.gm,sourceRevision);assert.equal(gameView(f.store,f.id,f.gm).roles[2]!.alive,true);
    navigate(f.store,f.id,f.gm,'forward',sourceRevision);assert.deepEqual(gameView(f.store,f.id,f.gm).morning[0]!.source,death.source);
  }finally{f.store.close();}
});

test('Möte: flera dödsfall med orsak eller uttryckligen ingen dog, bevarat till morgon och nästa dygn',()=>{
  const f=fixture();try{
    recordDayOutcome(f.store,f.id,f.gm,{outcome:'none'});assert.equal(gameView(f.store,f.id,f.gm).dayOutcome,'none');
    recordDayOutcome(f.store,f.id,f.gm,{outcome:'deaths',roleIds:f.state.roles.slice(0,2).map(r=>r.id),cause:'lynch',reason:'Utröstning'});
    let view=gameView(f.store,f.id,f.gm);assert.equal(view.morning.length,2);assert.ok(view.morning.every(d=>d.reason==='Utröstning'));assert.equal(view.dayOutcome,'deaths');
    assert.throws(()=>recordDayOutcome(f.store,f.id,f.gm,{outcome:'none'}));
    const other=f.state.roles[2]!;recordDayOutcome(f.store,f.id,f.gm,{outcome:'deaths',roleIds:[other.id],cause:'day',reason:'Gift från en fälla'});
    setPhase(f.store,f.id,f.gm,1);assert.throws(()=>recordDayOutcome(f.store,f.id,f.gm,{outcome:'none'}));
    setPhase(f.store,f.id,f.gm,3);view=gameView(f.store,f.id,f.gm);assert.equal(view.morning.length,3);assert.equal(view.morning[2]!.reason,'Gift från en fälla');
    advanceRound(f.store,f.id,f.gm);assert.equal(gameView(f.store,f.id,f.gm).dayOutcome,'pending');assert.equal(gameView(f.store,f.id,f.gm,1).morning[2]!.reason,'Gift från en fälla');
    assert.ok(gameLog(f.store,f.id,f.gm).some(e=>e.details.some(d=>d.includes('ingen dog under dagen'))));
  }finally{f.store.close();}
});

test('äldre Name-förmågor och dödsfall kan fortfarande läsas utan att ändra sparad JSON',()=>{
  const f=fixture();try{
    const legacy=JSON.parse(JSON.stringify(f.state));for(const role of legacy.roles)for(const power of role.powers)if(power.type.startsWith('player-'))power.type='Name';
    delete legacy.rounds[0].dayOutcome;legacy.rounds[0].deaths=[{roleId:legacy.roles[2].id,cause:'lynch',clue:'En fjäder'}];
    const json=JSON.stringify(legacy);const migrated=parseState(json);
    assert.equal(migrated.roles[0]!.powers[0]!.type,'player-kill');assert.equal(migrated.roles[2]!.powers[0]!.type,'player-other');
    assert.equal(migrated.rounds[0]!.deaths[0]!.reason,'Utröstning');assert.equal(migrated.rounds[0]!.dayOutcome,'deaths');assert.match(json,/'Name'|"Name"/);
  }finally{f.store.close();}
});

test('rollens bestående och dygnsvisa GM-anteckningar bevaras rätt vid rundbyte, läsning och bakåt/framåt',()=>{
  const f=fixture();try{
    const role=f.state.roles[2]!;setRoleFlags(f.store,f.id,f.gm,role.id,{notes:'HEMLIGT: 2 nycklar och 1 medicin',roundNotes:'HEMLIGT: smutsig i natt'});
    assert.ok(!JSON.stringify(gameView(f.store,f.id,f.player(2))).includes('HEMLIGT'));
    setPhase(f.store,f.id,f.gm,3);const before=loadGame(f.store,f.id).revision.id;advanceRound(f.store,f.id,f.gm);const after=loadGame(f.store,f.id).revision.id;
    let view=gameView(f.store,f.id,f.gm);assert.equal(view.roles[2]!.notes,'HEMLIGT: 2 nycklar och 1 medicin');assert.equal(view.roles[2]!.roundNotes,'');
    assert.equal(gameView(f.store,f.id,f.gm,1).roles[2]!.roundNotes,'HEMLIGT: smutsig i natt');
    navigate(f.store,f.id,f.gm,'back',after);assert.equal(loadGame(f.store,f.id).revision.id,before);assert.equal(gameView(f.store,f.id,f.gm).roles[2]!.roundNotes,'HEMLIGT: smutsig i natt');
    navigate(f.store,f.id,f.gm,'forward',before);assert.equal(gameView(f.store,f.id,f.gm).roles[2]!.roundNotes,'');
    setRoleFlags(f.store,f.id,f.gm,role.id,{roundNotes:'Blöt idag'});setRoleFlags(f.store,f.id,f.gm,role.id,{roundNotes:''});
    assert.equal(gameView(f.store,f.id,f.gm,1).roles[2]!.roundNotes,'HEMLIGT: smutsig i natt');
    assert.ok(gameLog(f.store,f.id,f.gm).some(e=>e.details.some(d=>d.includes('smutsig i natt'))));
  }finally{f.store.close();}
});

test('hemlig blockering tillåter val och döljer GM-information och opublicerade svar',()=>{
  const f=fixture();try {
    const role=f.state.roles[2]!;const power=role.powers[0]!;const target=f.state.roles[0]!;
    setRoleFlags(f.store,f.id,f.gm,role.id,{blocked:true,notes:'HEMLIGT'});setNotes(f.store,f.id,f.gm,'HEMLIGT GLOBALT');setPhase(f.store,f.id,f.gm,1);
    submitAction(f.store,f.id,f.player(2),role.id,power.id,'',target.id);
    setPhase(f.store,f.id,f.gm,2);setResponse(f.store,f.id,f.gm,role.id,power.id,'HEMLIGT BESKED',target.player);
    const hidden=gameView(f.store,f.id,f.player(2));const json=JSON.stringify(hidden);
    assert.equal(hidden.roles.length,1);assert.equal(hidden.roles[0]!.blocked,false);assert.equal(hidden.roles[0]!.powers[0]!.action!.value,target.player);
    assert.ok(!json.includes('HEMLIGT'));assert.equal(hidden.timeline.length,0);assert.deepEqual(hidden.morning,[]);
    setPhase(f.store,f.id,f.gm,3);assert.equal(gameView(f.store,f.id,f.player(2)).roles[0]!.powers[0]!.action!.response,'HEMLIGT BESKED');
    setRoleFlags(f.store,f.id,f.gm,role.id,{summoned:true});assert.equal(gameView(f.store,f.id,f.player(2)).roles[0]!.powers[0]!.action!.response,'');
  }finally{f.store.close();}
});

test('alla fyra powertyper, villkor och grupputförare följer normala spelarregler',()=>{
  const f=fixture();try{
    setPhase(f.store,f.id,f.gm,1);const [a,b,c]=f.state.roles;const group=a!.powers[0]!;
    submitAction(f.store,f.id,f.player(0),a!.id,group.id,'',c!.id);
    submitAction(f.store,f.id,f.player(1),b!.id,b!.powers[0]!.id,'',a!.id);
    const shared=gameView(f.store,f.id,f.gm).roles.slice(0,2).map(r=>r.powers[0]!.action!);
    assert.equal(shared[0]!.executorId,b!.id);assert.deepEqual(shared[0],shared[1]);
    const conditional=f.state.roles[4]!;assert.throws(()=>submitAction(f.store,f.id,f.player(4),conditional.id,conditional.powers[0]!.id,'',c!.id));
    enablePower(f.store,f.id,f.gm,conditional.id,conditional.powers[0]!.id,true);submitAction(f.store,f.id,f.player(4),conditional.id,conditional.powers[0]!.id,'Ingen',null);
    const yesno=f.state.roles[5]!;assert.throws(()=>submitAction(f.store,f.id,f.player(5),yesno.id,yesno.powers[0]!.id,'Kanske',null));submitAction(f.store,f.id,f.player(5),yesno.id,yesno.powers[0]!.id,'Nej',null);
    const text=f.state.roles[6]!;submitAction(f.store,f.id,f.player(6),text.id,text.powers[0]!.id,'Min fria text',null);
    const none=f.state.roles[7]!;assert.throws(()=>submitAction(f.store,f.id,f.player(7),none.id,none.powers[0]!.id,'val',null));
    setPhase(f.store,f.id,f.gm,2);setResponse(f.store,f.id,f.gm,none.id,none.powers[0]!.id,'Ett besked utan spelarval',null);
    assert.equal(gameView(f.store,f.id,f.gm).roles[7]!.powers[0]!.action!.response,'Ett besked utan spelarval');
    const other=createGame(f.store,f.gm,'Annat parti','test',demoState(f.store,8));assert.deepEqual(loadGame(f.store,other).state.rounds[0]!.actions,{});
  }finally{f.store.close();}
});

test('25 spelare genom 10 dygn behåller actions, anteckningar och återberättbar logg',()=>{
  const dir=mkdtempSync(join(tmpdir(),'maffia-'));const path=join(dir,'test.sqlite');const f=fixture(path,25);
  try{
    for(let day=1;day<=10;day++){
      setPhase(f.store,f.id,f.gm,1);const role=f.state.roles[2]!;submitAction(f.store,f.id,f.player(2),role.id,role.powers[0]!.id,'',f.state.roles[day%25]!.id);
      setNotes(f.store,f.id,f.gm,`Anteckning dygn ${day}`);setPhase(f.store,f.id,f.gm,2);setResponse(f.store,f.id,f.gm,role.id,role.powers[0]!.id,`Besked ${day}`,f.state.roles[day%25]!.player);setPhase(f.store,f.id,f.gm,3);
      if(day<10)advanceRound(f.store,f.id,f.gm);
    }
    assert.equal(loadGame(f.store,f.id).state.rounds.length,10);
    for(let day=1;day<=10;day++){const view=gameView(f.store,f.id,f.gm,day);assert.equal(view.notes,`Anteckning dygn ${day}`);assert.equal(view.roles[2]!.powers[0]!.action!.response,`Besked ${day}`);}
    const log=gameLog(f.store,f.id,f.gm);assert.ok(log.some(e=>e.round===1&&e.details.some(d=>d.includes('Besked 1'))));assert.ok(log.some(e=>e.round===10&&e.details.some(d=>d.includes('Besked 10'))));
    const revision=loadGame(f.store,f.id).revision.id;f.store.close();const reopened=new Store(path);try{assert.equal(loadGame(reopened,f.id).revision.id,revision);assert.equal(loadGame(reopened,f.id).state.rounds.length,10);}finally{reopened.close();}
    assert.ok(statSync(path).size<10_000_000,'Normalparti utan stor chatt ska rymmas väl under 10 MB');
  }finally{try{f.store.close();}catch{}rmSync(dir,{recursive:true,force:true});}
});

test('nytt dygn har tomma val och nollställda nattflaggor utan att radera gamla',()=>{
  const f=fixture();try{
    const role=f.state.roles[2]!;setPhase(f.store,f.id,f.gm,1);setRoleFlags(f.store,f.id,f.gm,role.id,{blocked:true,summoned:true});submitAction(f.store,f.id,f.player(2),role.id,role.powers[0]!.id,'Ingen',null);
    setPhase(f.store,f.id,f.gm,3);advanceRound(f.store,f.id,f.gm);const view=gameView(f.store,f.id,f.gm);
    assert.equal(view.game.round,2);assert.equal(view.roles[2]!.powers[0]!.action,null);assert.equal(view.roles[2]!.blocked,false);assert.equal(gameView(f.store,f.id,f.gm,1).roles[2]!.blocked,true);
  }finally{f.store.close();}
});

test('bakåt/framåt bevarar grenar och följer rätt väg efter flera bakåtsteg',()=>{
  const f=fixture();try{
    const start=loadGame(f.store,f.id).revision.id;setPhase(f.store,f.id,f.gm,1);const night=loadGame(f.store,f.id).revision.id;setPhase(f.store,f.id,f.gm,2);const oldDawn=loadGame(f.store,f.id).revision.id;
    navigate(f.store,f.id,f.gm,'back',oldDawn);setPhase(f.store,f.id,f.gm,3);const branch=loadGame(f.store,f.id).revision.id;
    jumpToRevision(f.store,f.id,f.gm,oldDawn);navigate(f.store,f.id,f.gm,'back',oldDawn);navigate(f.store,f.id,f.gm,'back',night);
    assert.equal(loadGame(f.store,f.id).revision.id,start);navigate(f.store,f.id,f.gm,'forward',start);navigate(f.store,f.id,f.gm,'forward',night);assert.equal(loadGame(f.store,f.id).revision.id,oldDawn);
    assert.ok(gameView(f.store,f.id,f.gm).timeline.some(t=>t.id===branch));assert.equal(gameLog(f.store,f.id,f.gm).find(e=>e.id===branch)!.activeBranch,false);
    assert.throws(()=>navigate(f.store,f.id,f.player(2),'back',oldDawn));
    setLiveGame(f.store,f.gm,null);const live=createGame(f.store,f.gm,'Live','live',demoState(f.store,4));assert.throws(()=>jumpToRevision(f.store,live,f.gm,loadGame(f.store,live).revision.id));
  }finally{f.store.close();}
});

test('chatt: medlemskap, oläst, omsändning och beständiga meddelanden',()=>{
  const f=fixture();try{
    const room=f.state.rooms.find(r=>r.kind==='gm'&&r.roleIds.includes(f.state.roles[2]!.id))!;const clientId=randomUUID();
    postMessage(f.store,f.id,f.player(2),room.id,'Hej GM',clientId);postMessage(f.store,f.id,f.player(2),room.id,'Hej GM',clientId);
    assert.equal(readMessages(f.store,f.id,f.gm,room.id).length,1);assert.equal(gameView(f.store,f.id,f.gm).rooms.find(r=>r.id===room.id)!.unread,1);
    markRead(f.store,f.id,f.gm,room.id,clientId);assert.equal(gameView(f.store,f.id,f.gm).rooms.find(r=>r.id===room.id)!.unread,0);
    assert.throws(()=>readMessages(f.store,f.id,f.player(3),room.id));assert.throws(()=>postMessage(f.store,f.id,f.player(3),room.id,'Fel spelare',randomUUID()));
    setPhase(f.store,f.id,f.gm,3);const group=f.state.rooms.find(r=>r.kind==='group')!;assert.throws(()=>postMessage(f.store,f.id,f.player(0),group.id,'Stängd',randomUUID()));postMessage(f.store,f.id,f.player(2),room.id,'Morgonfråga',randomUUID());
    advanceRound(f.store,f.id,f.gm);assert.equal(readMessages(f.store,f.id,f.gm,room.id).length,2);assert.throws(()=>gameLog(f.store,f.id,f.player(2)));
  }finally{f.store.close();}
});

test('Krönika fungerar i alla faser, skyddas av aktuell livsstatus och sparas i partiloggen', () => {
  const f = fixture();
  try {
    const [first, second, living] = [f.player(0), f.player(1), f.player(2)];
    const room = gameView(f.store, f.id, f.gm).rooms.find(room => room.kind === 'chronicle')!;
    const { state } = loadGame(f.store, f.id);
    state.rooms = state.rooms.filter(room => room.kind !== 'chronicle');
    assert.equal(parseState(JSON.stringify(state)).rooms.find(room => room.kind === 'chronicle')?.id, room.id);

    const gmPost = postMessage(f.store, f.id, f.gm, room.id, 'GM börjar föra krönika.', randomUUID());
    const denied = { status: 403 };
    assert.throws(() => readMessages(f.store, f.id, first, room.id), denied);
    setRoleFlags(f.store, f.id, f.gm, f.state.roles[0]!.id, { alive: false });
    assert.equal(gameView(f.store, f.id, first).rooms.find(room => room.id === 'chronicle')?.unread, 1);
    assert.ok(!gameView(f.store, f.id, living).rooms.some(room => room.id === 'chronicle'));
    assert.throws(() => readMessages(f.store, f.id, living, room.id), denied);
    assert.throws(() => postMessage(f.store, f.id, living, room.id, 'Otillåtet', randomUUID()), denied);
    assert.throws(() => markRead(f.store, f.id, living, room.id, gmPost.id), denied);
    markRead(f.store, f.id, first, room.id, gmPost.id);
    assert.equal(gameView(f.store, f.id, first).rooms.find(room => room.id === 'chronicle')?.unread, 0);

    for (const phase of [0, 1, 2, 3] as const) {
      if (phase !== 0) setPhase(f.store, f.id, f.gm, phase);
      postMessage(f.store, f.id, first, room.id, `Observation i fas ${phase}`, randomUUID());
    }
    advanceRound(f.store, f.id, f.gm);
    setRoleFlags(f.store, f.id, f.gm, f.state.roles[1]!.id, { alive: false });
    assert.equal(readMessages(f.store, f.id, second, room.id).length, 5);
    const posts = gameLog(f.store, f.id, f.gm).filter(entry => entry.kind === 'chronicle');
    assert.equal(posts.length, 5);
    assert.deepEqual(posts.slice(1).map(post => post.phase), [0, 1, 2, 3]);
    assert.ok(posts.slice(1).every(post => post.actor === first.name && post.round === 1 && post.activeBranch && post.time));
    assert.ok(posts[1]!.details.some(detail => detail.includes('Krönika: Observation i fas 0')));
    assert.throws(() => gameLog(f.store, f.id, second), denied);
    setRoleFlags(f.store, f.id, f.gm, f.state.roles[0]!.id, { alive: true });
    assert.throws(() => readMessages(f.store, f.id, first, room.id), denied);
    assert.equal(readMessages(f.store, f.id, second, room.id).length, 5);
  } finally { f.store.close(); }
});

test('manuella broadcasts väljer rätt mottagare och nedräkningen sparar en deadline utan automatiska utskick eller fasbyten',()=>{
  const f=fixture();try{
    setPhase(f.store,f.id,f.gm,1);const role=f.state.roles[2]!;submitAction(f.store,f.id,f.player(2),role.id,role.powers[0]!.id,'Ingen',null);
    assert.equal(broadcast(f.store,f.id,f.gm,'Till alla','alive').count,8);assert.equal(broadcast(f.store,f.id,f.gm,'Till ej klara','waiting').count,5);
    const messages=loadGame(f.store,f.id).state.messages.length;const now=Date.now();startCountdown(f.store,f.id,f.gm,5,now);const view=gameView(f.store,f.id,f.player(2));assert.equal(view.countdown!.deadline,new Date(now+300000).toISOString());assert.equal(loadGame(f.store,f.id).state.messages.length,messages);assert.equal(view.game.phase,1);
    const revision=loadGame(f.store,f.id).revision.id;navigate(f.store,f.id,f.gm,'back',revision);navigate(f.store,f.id,f.gm,'forward',loadGame(f.store,f.id).revision.id);assert.equal(gameView(f.store,f.id,f.gm).countdown!.paused,true);
    startCountdown(f.store,f.id,f.gm,1,now);assert.equal(gameView(f.store,f.id,f.gm).countdown!.paused,false);stopCountdown(f.store,f.id,f.gm);assert.equal(gameView(f.store,f.id,f.gm).countdown,null);assert.equal(loadGame(f.store,f.id).state.messages.length,messages);
    assert.throws(()=>startCountdown(f.store,f.id,f.player(2),5));assert.throws(()=>setPhase(f.store,f.id,f.player(2),2));
  }finally{f.store.close();}
});

test('morgonunderlag skiljer nattdöd från hängning och stannar hos GM',()=>{
  const f=fixture();try{
    recordDeath(f.store,f.id,f.gm,{roleId:f.state.roles[0]!.id,cause:'lynch',clue:'En vass tand låg kvar.'});setPhase(f.store,f.id,f.gm,2);
    recordDeath(f.store,f.id,f.gm,{roleId:f.state.roles[2]!.id,cause:'night',clue:'En fjäder hittades vid floden.'});
    const morning=gameView(f.store,f.id,f.gm).morning;assert.equal(morning.length,2);assert.deepEqual(morning.map(m=>m.cause),['lynch','night']);assert.equal(gameView(f.store,f.id,f.player(3)).morning.length,0);
    setPhase(f.store,f.id,f.gm,3);advanceRound(f.store,f.id,f.gm);assert.equal(gameView(f.store,f.id,f.gm).morning.length,0);assert.equal(gameView(f.store,f.id,f.gm,1).morning.length,2);
    assert.ok(gameLog(f.store,f.id,f.gm).some(e=>e.details.some(d=>d.includes('En fjäder'))));
  }finally{f.store.close();}
});

test('HTTP: login, åtkomst, massimulering och SSE-uppdatering utan omladdning',async()=>{
  const f=fixture();const app=createApp(f.store);const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',()=>resolve()));
  const address=server.address() as {port:number};const base=`http://127.0.0.1:${address.port}`;
  async function call(path:string,method='GET',body?:unknown,cookie=''){return fetch(base+'/api'+path,{method,headers:{...(cookie?{cookie}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});}
  const abort=new AbortController();let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  try{
    assert.equal((await call('/games')).status,401);const login=await call('/login','POST',{name:'GM',pin:'2468'});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie')!.split(';')[0]!;
    const stream=await fetch(`${base}/api/games/${f.id}/events`,{headers:{cookie},signal:abort.signal});assert.equal(stream.headers.get('content-type'),'text/event-stream');reader=stream.body!.getReader();await reader.read();
    assert.equal((await call(`/games/${f.id}/phase`,'POST',{phase:1},cookie)).status,200);
    const notification=await Promise.race([reader.read(),new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('SSE-notis saknades')),3000))]);assert.match(new TextDecoder().decode(notification.value),/event: change/);
    const unfinishedNight=await call(`/games/${f.id}/phase`,'POST',{phase:2},cookie);assert.equal(unfinishedNight.status,409);assert.equal((await unfinishedNight.json()).phaseGuard.kind,'actions');
    const sim=await call(`/games/${f.id}/simulate`,'POST',{},cookie);assert.equal(sim.status,200);assert.ok(gameView(f.store,f.id,f.gm).roles.every(r=>r.finished));
    assert.equal((await call(`/games/${f.id}/phase`,'POST',{phase:2,expectedPhase:1},cookie)).status,200);
    const unfinishedDawn=await call(`/games/${f.id}/phase`,'POST',{phase:3},cookie);assert.equal(unfinishedDawn.status,409);const dawnGuard=(await unfinishedDawn.json()).phaseGuard;assert.equal(dawnGuard.kind,'responses');
    assert.equal((await call(`/games/${f.id}/phase`,'POST',{phase:3,expectedPhase:2,overrideToken:dawnGuard.token},cookie)).status,200);
    const playerLogin=await call('/login','POST',{name:'Charlie',pin:'1103'});const playerCookie=playerLogin.headers.get('set-cookie')!.split(';')[0]!;
    assert.equal((await call(`/games/${f.id}/log`,'GET',undefined,playerCookie)).status,403);assert.equal((await call(`/games/${f.id}/phase`,'POST',{phase:3},playerCookie)).status,403);
  }finally{abort.abort();await reader?.cancel().catch(()=>{});server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.store.close();}
});

test('mobilspelare: egna val, privat data, besked och wifi-Origin via HTTP',async()=>{
  const f=fixture();const server=createApp(f.store).listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  let cookie='';
  async function call(path:string,method='GET',body?:unknown,origin=base){return fetch(base+'/api'+path,{method,headers:{cookie,origin,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});}
  try{
    const login=await call('/login','POST',{name:'Charlie',pin:'1103'});assert.equal(login.status,200);cookie=login.headers.get('set-cookie')!.split(';')[0]!;
    const role=f.state.roles[2]!;const power=role.powers[0]!;const other=f.state.roles[0]!;
    setPhase(f.store,f.id,f.gm,1);setRoleFlags(f.store,f.id,f.gm,role.id,{blocked:true,notes:'Hemligt föremål',roundNotes:'Hemlig natt',morningNotes:'Hemlig morgon'});setNotes(f.store,f.id,f.gm,'GM-hemlighet');
    const choice=`/games/${f.id}/roles/${role.id}/powers/${power.id}/action`;
    assert.equal((await call(choice,'POST',{value:'Ingen'},'http://annan-sida.example')).status,403);
    assert.equal((await call(choice,'POST',{value:'Ingen'})).status,200,'Hemlig blockering hindrar inte spelarval via HTTP');
    assert.equal((await call(`/games/${f.id}/roles/${other.id}/powers/${other.powers[0]!.id}/action`,'POST',{value:'Ingen'})).status,403);
    const personal=f.state.rooms.find(r=>r.kind==='gm'&&r.roleIds.includes(role.id))!;
    const forbidden=f.state.rooms.find(r=>r.kind==='gm'&&r.roleIds.includes(other.id))!;
    assert.equal((await call(`/games/${f.id}/rooms/${forbidden.id}/messages`)).status,403);
    const clientId=randomUUID();assert.equal((await call(`/games/${f.id}/rooms/${personal.id}/messages`,'POST',{body:'Från mobilen',clientId})).status,200);
    assert.equal(readMessages(f.store,f.id,f.gm,personal.id)[0]!.body,'Från mobilen');
    setPhase(f.store,f.id,f.gm,2);setResponse(f.store,f.id,f.gm,role.id,power.id,'Privat morgonbesked','Ingen');
    const dawn=await (await call(`/games/${f.id}?round=999`)).json();assert.equal(dawn.roles.length,1);assert.equal(dawn.roles[0].id,role.id);assert.equal(dawn.roles[0].blocked,false);assert.equal(dawn.roles[0].powers[0].action.response,'');assert.equal(dawn.notes,'');assert.equal(dawn.timeline.length,0);assert.equal(dawn.morning.length,0);
    for(const secret of ['Hemligt föremål','Hemlig natt','Hemlig morgon','GM-hemlighet','Privat morgonbesked'])assert.ok(!JSON.stringify(dawn).includes(secret));
    assert.equal((await call(choice,'POST',{value:'Ingen'})).status,409);
    setPhase(f.store,f.id,f.gm,3);const morning=await (await call(`/games/${f.id}`)).json();assert.equal(morning.roles[0].powers[0].action.response,'Privat morgonbesked');
    setRoleFlags(f.store,f.id,f.gm,role.id,{summoned:true});const summoned=await (await call(`/games/${f.id}`)).json();assert.equal(summoned.roles[0].summoned,true);assert.equal(summoned.roles[0].powers[0].action.response,'');
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.store.close();}
});

test('Live är en enda markering, behåller testhistorik och begränsar spelarnas partilista',()=>{
  const f=fixture();try{
    const second=createGame(f.store,f.gm,'Andra testet','test',demoState(f.store,8));
    assert.equal(liveGameId(f.store),f.id);assert.deepEqual(listGames(f.store,f.player(0)).map(g=>g.id),[f.id]);
    setLiveGame(f.store,f.gm,second);assert.equal(listGames(f.store,f.gm).filter(g=>g.isLive).length,1);assert.equal(gameView(f.store,f.id,f.gm).game.isLive,false);assert.equal(gameView(f.store,second,f.gm).game.mode,'test');
    assert.deepEqual(listGames(f.store,f.player(0)).map(g=>g.id),[second]);assert.throws(()=>setLiveGame(f.store,f.player(0),f.id));
    assert.throws(()=>setLiveGame(f.store,f.gm,'saknas'));assert.equal(liveGameId(f.store),second);
    assert.throws(()=>createGame(f.store,f.gm,'Skarpt','live',demoState(f.store,8)));assert.equal(liveGameId(f.store),second);
    const revision=loadGame(f.store,second).revision.id;navigate(f.store,second,f.gm,'back',revision);assert.equal(liveGameId(f.store),second,'Testhistoria får inte återställa Live-markeringen');
    setLiveGame(f.store,f.gm,null);assert.equal(listGames(f.store,f.player(0)).length,0);assert.ok(listGames(f.store,f.gm).length>=2);
    const live=createGame(f.store,f.gm,'Skarpt','live',demoState(f.store,8));assert.equal(liveGameId(f.store),live);
  }finally{f.store.close();}
});

test('Live-migrering väljer högst ett äldre skarpt parti och bevarar avmarkering efter omstart',()=>{
  const dir=mkdtempSync(join(tmpdir(),'maffia-live-'));const path=join(dir,'game.sqlite');const f=fixture(path);
  try{
    const second=createGame(f.store,f.gm,'Äldre skarpt parti','test',demoState(f.store,8));
    f.store.db.exec("UPDATE games SET mode='live'; DROP TABLE live_game;");f.store.close();
    const migrated=new Store(path);try{const selected=liveGameId(migrated);assert.ok(selected===f.id||selected===second);assert.equal(listGames(migrated,f.gm).filter(g=>g.isLive).length,1);setLiveGame(migrated,f.gm,null);}finally{migrated.close();}
    const reopened=new Store(path);try{assert.equal(liveGameId(reopened),null);assert.equal(listGames(reopened,f.gm).length,2);assert.equal(listGames(reopened,f.player(0)).length,0);}finally{reopened.close();}
  }finally{try{f.store.close();}catch{}rmSync(dir,{recursive:true,force:true});}
});

function setupFixture(){
  const f=fixture();seedLibrary(f.store);const data=setupData(f.store);const template=data.templates.find(t=>t.players===8&&t.name.includes('fyra'))!;const roster=createRoster(f.store,{name:'Testspelare',mode:'test',count:8});return {...f,template,roster};
}

test('biblioteket har CRUD, relationer och mallar med exakt antal roller',()=>{
  const f=fixture();try{
    const group=saveLibrary(f.store,'groups',{name:'Testgrupp',description:'Beskrivning',chat:true});const win=saveLibrary(f.store,'wins',{name:'Vinn',description:'Överlev'});const power=saveLibrary(f.store,'powers',{name:'Fråga',description:'Fråga GM',type:'Text',gmResponse:true});const role=saveLibrary(f.store,'roles',{name:'Ny roll',summary:'Beskrivning',gmHint:'Hemligt',groupId:group,winId:win,powerIds:[power]});
    const data=setupData(f.store);assert.deepEqual(data.roles[0]!.powerIds,[power]);assert.equal(data.groups[0]!.chat,true);assert.equal(data.powers[0]!.gmResponse,true);
    saveLibrary(f.store,'roles',{...data.roles[0],name:'Ändrad roll'},role);assert.equal(setupData(f.store).roles[0]!.name,'Ändrad roll');
    assert.throws(()=>saveLibrary(f.store,'roles',{...data.roles[0],powerIds:[power,power]},role));assert.deepEqual(setupData(f.store).roles[0]!.powerIds,[power]);
    assert.throws(()=>savePartyTemplate(f.store,{name:'Fel antal',players:8,theme:'jungle',roleIds:[role,role,role,role]}));
    const template=savePartyTemplate(f.store,{name:'Fyra roller',players:4,theme:'jungle',roleIds:[role,role,role,role]});assert.equal(setupData(f.store).templates[0]!.roleIds.length,4);
    assert.throws(()=>deleteLibrary(f.store,'roles',role));assert.throws(()=>deleteLibrary(f.store,'powers',power));assert.throws(()=>deleteLibrary(f.store,'wins',win));assert.throws(()=>deleteLibrary(f.store,'groups',group));
    f.store.run('DELETE FROM party_templates WHERE id=?',template);deleteLibrary(f.store,'roles',role);deleteLibrary(f.store,'powers',power);deleteLibrary(f.store,'wins',win);deleteLibrary(f.store,'groups',group);assert.equal(setupData(f.store).roles.length,0);
  }finally{f.store.close();}
});

test('testspelare får fiktiva namn och slumpade PIN medan skarpa konton kan namnges och återanvändas',()=>{
  const f=fixture();try{
    const generated=createRoster(f.store,{name:'Test',mode:'test',count:8});assert.equal(generated.credentials.length,8);assert.equal(new Set(generated.credentials.map(p=>p.id)).size,8);assert.ok(generated.credentials.every(p=>/^\d{6}$/.test(p.pin)));
    const data=JSON.stringify(setupData(f.store));for(const player of generated.credentials){assert.ok(!data.includes(player.pin));const row=f.store.one<{pin_hash:string}>('SELECT pin_hash FROM users WHERE id=?',player.id)!;assert.ok(checkPin(player.pin,row.pin_hash));assert.notEqual(row.pin_hash,player.pin);}
    const roster=createRoster(f.store,{name:'Skarpt',mode:'live'});assert.throws(()=>addRosterPlayer(f.store,roster.id,{name:'Riktig person'}));const player=addRosterPlayer(f.store,roster.id,{name:'Riktig person',pin:'5678'});
    const other=createRoster(f.store,{name:'Nästa kväll',mode:'live'});assert.equal(addRosterPlayer(f.store,other.id,{name:'Riktig person',pin:'9999'}),player);assert.ok(checkPin('5678',f.store.one<{pin_hash:string}>('SELECT pin_hash FROM users WHERE id=?',player)!.pin_hash),'Att återanvända kontot ändrar inte PIN');
    assert.throws(()=>addRosterPlayer(f.store,roster.id,{name:'GM',pin:'4567'}));updatePlayer(f.store,player,{name:'Nytt namn',pin:'8765'});assert.ok(checkPin('8765',f.store.one<{pin_hash:string}>('SELECT pin_hash FROM users WHERE id=?',player)!.pin_hash));assert.throws(()=>updatePlayer(f.store,f.gm.id,{name:'Intrång',pin:'1111'}));
  }finally{f.store.close();}
});

test('rollfördelningen är ett privat utkast, omslumpning och manuellt byte kräver unik fördelning och aktuell revision',()=>{
  const f=setupFixture();try{
    const short=createRoster(f.store,{name:'För få',mode:'test',count:4});assert.throws(()=>prepareGame(f.store,{name:'Fel',templateId:f.template.id,rosterId:short.id}));
    const originalLive=liveGameId(f.store);const key=prepareGame(f.store,{name:'Förberett',templateId:f.template.id,rosterId:f.roster.id});let draft=setupData(f.store).preparations.find(p=>p.id===key)!;
    assert.equal(draft.gameId,null);assert.equal(liveGameId(f.store),originalLive);assert.ok(draft.state.roles.every(r=>r.alive&&!r.notes));assert.equal(draft.state.rounds[0]!.phase,0);assert.deepEqual(draft.state.messages,[]);assert.equal(new Set(draft.state.roles.map(r=>r.userId)).size,8);
    const first=draft.state.roles[0]!,second=draft.state.roles[1]!;const assignments=draft.state.roles.map(r=>({roleId:r.id,userId:r.id===first.id?second.userId:r.id===second.id?first.userId:r.userId}));
    changeAssignment(f.store,key,draft.revision,assignments);assert.throws(()=>changeAssignment(f.store,key,draft.revision));draft=setupData(f.store).preparations.find(p=>p.id===key)!;assert.equal(draft.state.roles[0]!.userId,second.userId);assert.equal(draft.state.roles[1]!.userId,first.userId);
    assert.throws(()=>changeAssignment(f.store,key,draft.revision,assignments.map(a=>({...a,userId:first.userId}))));assert.throws(()=>changeAssignment(f.store,key,draft.revision,assignments.map(a=>({...a,roleId:first.id}))));
    changeAssignment(f.store,key,draft.revision);const shuffled=setupData(f.store).preparations.find(p=>p.id===key)!;assert.equal(new Set(shuffled.state.roles.map(r=>r.userId)).size,8);assert.equal(new Set(shuffled.state.roles.map(r=>r.id)).size,8);assert.equal(liveGameId(f.store),originalLive);
    for(const room of shuffled.state.rooms.filter(r=>r.kind==='gm'))assert.equal(room.name,shuffled.state.roles.find(r=>r.id===room.roleIds[0])!.player);
  }finally{f.store.close();}
});

test('godkännande gör ett parti Live, malländringar påverkar inte kopian, nollställning bevarar hela det gamla partiet',()=>{
  const f=setupFixture();try{
    const key=prepareGame(f.store,{name:'Runda igen',templateId:f.template.id,rosterId:f.roster.id});let draft=setupData(f.store).preparations.find(p=>p.id===key)!;const snapshot=JSON.stringify(draft.state);
    const source=setupData(f.store).roles.find(r=>r.id===f.template.roleIds[0])!;saveLibrary(f.store,'roles',{...source,name:'Ny biblioteksroll'},source.id);assert.equal(JSON.stringify(setupData(f.store).preparations.find(p=>p.id===key)!.state),snapshot);
    assert.throws(()=>approvePreparation(f.store,f.gm,key,draft.revision));for(const player of arrivals(f.store,f.roster.id))markChecked(f.store,f.roster.id,player.id,f.gm,true);const approved=approvePreparation(f.store,f.gm,key,draft.revision,true);assert.equal(liveGameId(f.store),approved.gameId);assert.equal(loadGame(f.store,approved.gameId).state.roles[0]!.name,draft.state.roles[0]!.name);assert.equal(listGames(f.store,f.gm).filter(g=>g.isLive).length,1);
    draft=setupData(f.store).preparations.find(p=>p.id===key)!;assert.throws(()=>changeAssignment(f.store,key,draft.revision));assert.throws(()=>approvePreparation(f.store,f.gm,key,draft.revision));
    const role=loadGame(f.store,approved.gameId).state.roles[0]!;setNotes(f.store,approved.gameId,f.gm,'Gammal hemlighet');setRoleFlags(f.store,approved.gameId,f.gm,role.id,{notes:'Föremål'});const oldCount=f.store.one<{n:number}>('SELECT count(*) n FROM revisions WHERE game_id=?',approved.gameId)!.n;
    resetPreparation(f.store,f.gm,key,draft.revision);assert.equal(liveGameId(f.store),null);assert.equal(loadGame(f.store,approved.gameId).state.roles[0]!.notes,'Föremål');assert.ok(f.store.one<{n:number}>('SELECT count(*) n FROM revisions WHERE game_id=?',approved.gameId)!.n>=oldCount);
    draft=setupData(f.store).preparations.find(p=>p.id===key)!;assert.equal(draft.gameId,null);const restarted=approvePreparation(f.store,f.gm,key,draft.revision);assert.notEqual(restarted.gameId,approved.gameId);assert.equal(loadGame(f.store,restarted.gameId).state.rounds[0]!.notes,'');assert.equal(loadGame(f.store,restarted.gameId).state.roles[0]!.notes,'');assert.equal(loadGame(f.store,restarted.gameId).state.rounds[0]!.phase,0);
  }finally{f.store.close();}
});

test('ändrad spelarlista blockerar godkännande utan att byta Live-parti',()=>{
  const f=setupFixture();try{
    const key=prepareGame(f.store,{name:'Utkast',templateId:f.template.id,rosterId:f.roster.id});const draft=setupData(f.store).preparations.find(p=>p.id===key)!;const current=liveGameId(f.store);const player=draft.state.roles[0]!;updatePlayer(f.store,player.userId,{name:'Namn ändrat efter granskning'});assert.throws(()=>approvePreparation(f.store,f.gm,key,draft.revision,true));assert.equal(liveGameId(f.store),current);assert.equal(setupData(f.store).preparations.find(p=>p.id===key)!.gameId,null);
  }finally{f.store.close();}
});

test('HTTP: hela förberedelseflödet är GM-skyddat och spelare ser roller först efter godkännande',async()=>{
  const f=fixture();seedLibrary(f.store);const server=createApp(f.store).listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;const abort=new AbortController();let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
  async function call(path:string,cookie='',method='GET',body?:unknown){return fetch(base+'/api'+path,{method,headers:{cookie,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});}
  async function login(name:string,pin:string){const res=await call('/login','','POST',{name,pin});assert.equal(res.status,200);return res.headers.get('set-cookie')!.split(';')[0]!;}
  try{
    assert.equal((await call('/setup')).status,401);const gmCookie=await login('GM','2468');const oldPlayer=await login('Alex','1101');assert.equal((await call('/setup',oldPlayer)).status,403);assert.equal((await call('/setup/library/roles',oldPlayer,'POST',{})).status,403);
    const group=await call('/setup/library/groups',gmCookie,'POST',{name:'HTTP-grupp',chat:true});assert.equal(group.status,201);const groupId=(await group.json()).id;assert.equal((await call('/setup/library/groups/'+groupId,gmCookie,'PUT',{name:'Ändrad grupp',chat:false})).status,200);assert.equal((await call('/setup/library/groups/'+groupId,gmCookie,'DELETE')).status,200);
    const library=await(await call('/setup',gmCookie)).json();assert.ok(library.roles.length>=25);assert.ok(!JSON.stringify(library).includes('pin_hash'));
    const templateResponse=await call('/setup/templates',gmCookie,'POST',{name:'Fyra HTTP-roller',players:4,theme:'jungle',roleIds:library.roles.slice(0,4).map((r:{id:string})=>r.id)});assert.equal(templateResponse.status,201);const templateId=(await templateResponse.json()).id;
    const rosterResponse=await call('/setup/rosters',gmCookie,'POST',{name:'Fyra HTTP-spelare',mode:'test',count:4});assert.equal(rosterResponse.status,201);const rosterResult=await rosterResponse.json();for(const player of arrivals(f.store,rosterResult.id))markChecked(f.store,rosterResult.id,player.id,f.gm,true);const person=rosterResult.credentials[0];let playerCookie=await login(person.name,person.pin);assert.deepEqual(await(await call('/games',playerCookie)).json(),[]);
    const preparation=await call('/setup/preparations',gmCookie,'POST',{name:'HTTP-start',templateId,rosterId:rosterResult.id});assert.equal(preparation.status,201);const preparationId=(await preparation.json()).id;let draft=setupData(f.store).preparations.find(p=>p.id===preparationId)!;
    assert.equal((await call('/setup/preparations/'+preparationId+'/approve',playerCookie,'POST',{revision:draft.revision,replaceLive:true})).status,403);assert.deepEqual(await(await call('/games',playerCookie)).json(),[]);assert.equal((await call('/games/'+f.id+'/live',gmCookie,'PUT',{enabled:true})).status,409,'Gamla API:t får inte kringgå granskning');assert.equal((await call('/games',gmCookie,'POST',{name:'Kringgå',size:4,mode:'live'})).status,400);
    const stream=await fetch(base+'/api/events',{headers:{cookie:playerCookie},signal:abort.signal});reader=stream.body!.getReader();await reader.read();
    assert.equal((await call('/setup/preparations/'+preparationId+'/approve',gmCookie,'POST',{revision:draft.revision})).status,409);
    assert.equal((await call('/setup/preparations/'+preparationId+'/shuffle',gmCookie,'POST',{revision:draft.revision})).status,200);assert.equal((await call('/setup/preparations/'+preparationId+'/approve',gmCookie,'POST',{revision:draft.revision,replaceLive:true})).status,409);draft=setupData(f.store).preparations.find(p=>p.id===preparationId)!;
    const approval=await call('/setup/preparations/'+preparationId+'/approve',gmCookie,'POST',{revision:draft.revision,replaceLive:true});assert.equal(approval.status,200);const gameId=(await approval.json()).gameId;
    const notice=await Promise.race([reader.read(),new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error('Saknar Live-notis')),3000);timer.unref();})]);assert.match(new TextDecoder().decode(notice.value),/event: catalog/);
    assert.deepEqual((await(await call('/games',playerCookie)).json()).map((g:{id:string})=>g.id),[gameId]);const view=await(await call('/games/'+gameId,playerCookie)).json();assert.equal(view.roles.length,1);assert.equal(view.roles[0].userId,person.id);assert.equal(view.game.phase,0);
    assert.equal((await call('/games/'+f.id,playerCookie)).status,403);assert.equal((await call('/games/'+f.id+'/events',playerCookie)).status,403);assert.equal((await call('/setup',playerCookie)).status,403);
    const personalRoom=view.rooms.find((r:{kind:string})=>r.kind==='gm');assert.equal((await call(`/games/${gameId}/rooms/${personalRoom.id}/messages`,playerCookie,'POST',{body:'Hej från nya kontot',clientId:randomUUID()})).status,200);
    assert.equal((await call('/setup/players/'+person.id,gmCookie,'PUT',{name:person.name,pin:'1234567'})).status,200);assert.equal((await(await call('/session',playerCookie)).json()).user,null);playerCookie=await login(person.name,'1234567');
    draft=setupData(f.store).preparations.find(p=>p.id===preparationId)!;assert.equal((await call('/setup/preparations/'+preparationId+'/reset',gmCookie,'POST',{revision:draft.revision})).status,200);assert.deepEqual(await(await call('/games',playerCookie)).json(),[]);assert.equal(readMessages(f.store,gameId,f.gm,personalRoom.id)[0]!.body,'Hej från nya kontot');assert.equal((await call('/games/'+gameId,gmCookie)).status,200);
  }finally{abort.abort();await reader?.cancel().catch(()=>{});server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.store.close();}
});

test('skarpt förberett parti kräver namngivna konton och godkännande och tillåter inte testnavigering',()=>{
  const f=fixture();seedLibrary(f.store);try{
    const data=setupData(f.store);const template=savePartyTemplate(f.store,{name:'Fyra skarpa roller',players:4,theme:'classic',roleIds:data.roles.slice(0,4).map(role=>role.id)});const roster=createRoster(f.store,{name:'Riktiga deltagare',mode:'live'});
    for(const name of ['Ada Andersson','Bertil Berg','Cecilia Carlsson','David Dahl'])addRosterPlayer(f.store,roster.id,{name,pin:'5678'});
    const preparation=prepareGame(f.store,{name:'Skarpa kvällen',templateId:template,rosterId:roster.id});const draft=setupData(f.store).preparations.find(p=>p.id===preparation)!;assert.equal(draft.gameId,null);assert.equal(draft.mode,'live');assert.equal(liveGameId(f.store),f.id);
    for(const player of arrivals(f.store,roster.id))markChecked(f.store,roster.id,player.id,f.gm,true);const result=approvePreparation(f.store,f.gm,preparation,draft.revision,true);const view=gameView(f.store,result.gameId,f.gm);assert.equal(view.game.mode,'live');assert.equal(view.game.isLive,true);assert.equal(view.game.theme,'classic');assert.equal(view.canUndo,false);assert.deepEqual(new Set(view.roles.map(role=>role.player)),new Set(['Ada Andersson','Bertil Berg','Cecilia Carlsson','David Dahl']));assert.throws(()=>navigate(f.store,result.gameId,f.gm,'back',view.revision));
  }finally{f.store.close();}
});

test('publik namnlista visar bara Live-partiets spelarkonton och lämnar autentisering och GM-inloggning intakta',async()=>{
  const f=fixture();const server=createApp(f.store).listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  async function names(){const res=await fetch(base+'/api/login/players');assert.equal(res.status,200);return res.json();}
  async function login(name:string,pin:string){return fetch(base+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name,pin})});}
  try{
    const initial=await names();assert.deepEqual(initial,{names:f.state.roles.map(role=>role.player).sort((a,b)=>a.localeCompare(b,'sv'))});assert.ok(!initial.names.includes('GM'));assert.deepEqual(Object.keys(initial),['names']);
    addUser(f.store,'Utanför partiet','9876');assert.ok(!(await names()).names.includes('Utanför partiet'));
    const role=f.state.roles[0]!;setRoleFlags(f.store,f.id,f.gm,role.id,{alive:false,notes:'Hemlig info'});assert.ok((await names()).names.includes(role.player),'Döda spelare ska fortfarande kunna logga in');assert.ok(!JSON.stringify(await names()).includes('Hemlig info'));
    const person=f.state.roles[1]!;updatePlayer(f.store,person.userId,{name:'Ändrat kontonamn'});assert.ok((await names()).names.includes('Ändrat kontonamn'));assert.ok(!(await names()).names.includes(person.player));
    assert.equal((await fetch(base+'/api/games')).status,401);assert.equal((await login(role.player,'0000')).status,401);assert.equal((await login('GM','2468')).status,200);
    setLiveGame(f.store,f.gm,null);assert.deepEqual(await names(),{names:[]});
    const small=createGame(f.store,f.gm,'Fyra spelare','test',demoState(f.store,4));setLiveGame(f.store,f.gm,small);assert.equal((await names()).names.length,4);assert.ok(!(await names()).names.includes('Harper'));
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.store.close();}
});

async function examplePhoto(){return sharp({create:{width:900,height:1200,channels:3,background:'#567a42'}}).jpeg().withMetadata({orientation:6}).toBuffer();}

test('fristående ankomstlista fungerar före mallval, foton är privata och inaktiva räknas inte vid start',async()=>{
  const f=fixture();seedLibrary(f.store);try{
    setLiveGame(f.store,f.gm,null);const roster=createRoster(f.store,{name:'Ankomster',mode:'live'});const ids:string[]=[];
    for(const name of ['Anja','Bosse','Cleo','Dag','Ej anländ'])ids.push(addRosterPlayer(f.store,roster.id,{name,pin:'5432'}));openLobby(f.store,roster.id,true);
    const player:User={id:ids[0]!,name:'Anja',admin:false};const before=ownCheckIn(f.store,player)!;assert.equal(before.started,false);assert.equal(before.player.checkedIn,false);assert.ok(!JSON.stringify(before).includes('powers'));assert.equal(setupData(f.store).preparations.length,0);
    const checked=await savePhoto(f.store,player,await examplePhoto(),before.contextKey);assert.equal(checked!.player.checkedIn,true);const photoId=checked!.player.photoId!;const metadata=await sharp(photoBytes(f.store,player,photoId)).metadata();assert.equal(metadata.format,'jpeg');assert.ok(metadata.width!<=640&&metadata.height!<=640);assert.equal(metadata.exif,undefined);assert.equal(metadata.orientation,undefined);
    const other:User={id:ids[1]!,name:'Bosse',admin:false};assert.throws(()=>photoBytes(f.store,other,photoId));assert.throws(()=>markChecked(f.store,roster.id,other.id,other,true));
    const template=savePartyTemplate(f.store,{name:'Fyra',players:4,theme:'jungle',roleIds:setupData(f.store).roles.slice(0,4).map(role=>role.id)});assert.throws(()=>prepareGame(f.store,{name:'För många',templateId:template,rosterId:roster.id}));
    setArrivalActive(f.store,roster.id,ids[4]!,false);assert.equal(arrivals(f.store,roster.id).filter(p=>p.active).length,4);assert.equal(ownCheckIn(f.store,{id:ids[4]!,name:'Ej anländ',admin:false}),null);
    const draftId=prepareGame(f.store,{name:'Kvällen',templateId:template,rosterId:roster.id});let draft=setupData(f.store).preparations.find(p=>p.id===draftId)!;assert.throws(()=>approvePreparation(f.store,f.gm,draftId,draft.revision),/inte incheckade/);
    setArrivalActive(f.store,roster.id,ids[4]!,true);assert.throws(()=>approvePreparation(f.store,f.gm,draftId,draft.revision),/Spelarlistan har ändrats/);setArrivalActive(f.store,roster.id,ids[4]!,false);
    for(const id of ids.slice(1,4))markChecked(f.store,roster.id,id,f.gm,true);
    const first=draft.state.roles[0]!,second=draft.state.roles[1]!;changeAssignment(f.store,draftId,draft.revision,draft.state.roles.map(role=>({roleId:role.id,userId:role.id===first.id?second.userId:role.id===second.id?first.userId:role.userId})));draft=setupData(f.store).preparations.find(p=>p.id===draftId)!;
    const started=approvePreparation(f.store,f.gm,draftId,draft.revision);const state=loadGame(f.store,started.gameId).state;assert.equal(state.roles.length,4);assert.ok(!state.roles.some(role=>role.userId===ids[4]));assert.equal(state.roles.find(role=>role.userId===player.id)!.photoId,photoId);assert.ok(photoBytes(f.store,other,photoId).length>0,'Deltagare får se varandras foton efter start');assert.equal(setupData(f.store).checkinRosterId,null);
    openLobby(f.store,roster.id,true);assert.equal(ownCheckIn(f.store,player)!.started,true,'Foto för samma ankomstlista ska uppdatera redan pågående parti');const updated=await savePhoto(f.store,player,await examplePhoto(),ownCheckIn(f.store,player)!.contextKey);assert.equal(loadGame(f.store,started.gameId).state.roles.find(role=>role.userId===player.id)!.photoId,updated!.player.photoId);openLobby(f.store,roster.id,false);
    const ownRole=state.roles.find(role=>role.userId===player.id)!;assert.equal(gameView(f.store,started.gameId,other).targets.find(target=>target.id===ownRole.id)!.photoId,updated!.player.photoId);
    setRoleFlags(f.store,started.gameId,f.gm,ownRole.id,{alive:false});assert.equal(gameView(f.store,started.gameId,other).targets.find(target=>target.id===ownRole.id)!.alive,false);
  }finally{f.store.close();}
});

test('foton versionssparas utan duplicerade bilddata i snapshots och ogiltiga bilder ändrar inte incheckningen',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'maffia-photo-'));const path=join(dir,'game.sqlite');const f=fixture(path);
  try{
    const player=f.player(0);const key=ownCheckIn(f.store,player)!.contextKey;const oldRevision=loadGame(f.store,f.id).revision.id;
    await assert.rejects(savePhoto(f.store,player,Buffer.from('<svg/>'),key));await assert.rejects(savePhoto(f.store,player,Buffer.alloc(513*1024),key));assert.equal(f.store.one<{n:number}>('SELECT count(*) n FROM photo_assets')!.n,0);
    const saved=await savePhoto(f.store,player,await examplePhoto(),key);const photo=saved!.player.photoId!;const newRevision=loadGame(f.store,f.id).revision.id;assert.notEqual(newRevision,oldRevision);const json=f.store.one<{state_json:string}>('SELECT state_json FROM revisions WHERE id=?',newRevision)!.state_json;assert.ok(json.includes(photo));assert.ok(!json.includes('base64'));
    navigate(f.store,f.id,f.gm,'back',newRevision);assert.equal(loadGame(f.store,f.id).state.roles[0]!.photoId,undefined);assert.ok(photoBytes(f.store,f.gm,photo).length>0);navigate(f.store,f.id,f.gm,'forward',oldRevision);assert.equal(loadGame(f.store,f.id).state.roles[0]!.photoId,photo);
    f.store.close();const reopened=new Store(path);try{assert.ok(photoBytes(reopened,player,photo).length>0);assert.equal(loadGame(reopened,f.id).state.roles[0]!.photoId,photo);}finally{reopened.close();}
  }finally{try{f.store.close();}catch{}rmSync(dir,{recursive:true,force:true});}
});

test('HTTP: incheckning och kamerafoto kräver konto, ger ingen rollinfo och tillåter bara GM att avaktivera eller checka in andra',async()=>{
  const f=fixture();setLiveGame(f.store,f.gm,null);const roster=createRoster(f.store,{name:'Entrén',mode:'live'});const person=addRosterPlayer(f.store,roster.id,{name:'Ny gäst',pin:'6789'});addRosterPlayer(f.store,roster.id,{name:'Annan gäst',pin:'9876'});
  const server=createApp(f.store).listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  async function call(path:string,cookie='',method='GET',body?:unknown){return fetch(base+'/api'+path,{method,headers:{cookie,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});}
  async function login(name:string,pin:string){const res=await call('/login','','POST',{name,pin});assert.equal(res.status,200);return res.headers.get('set-cookie')!.split(';')[0]!;}
  try{
    assert.equal((await call('/checkin')).status,401);const gm=await login('GM','2468');const player=await login('Ny gäst','6789');const other=await login('Annan gäst','9876');
    assert.deepEqual((await(await call('/login/players')).json()).names,[]);assert.equal((await call(`/checkin/rosters/${roster.id}/lobby`,gm,'PUT',{enabled:true})).status,200);assert.deepEqual((await(await call('/login/players')).json()).names,['Annan gäst','Ny gäst']);assert.deepEqual(await(await call('/games',player)).json(),[]);
    const info=(await(await call('/checkin',player)).json()).checkin;assert.equal(info.contextKey,'roster:'+roster.id);assert.deepEqual(Object.keys(info).sort(),['contextKey','name','player','started']);assert.ok(!JSON.stringify(info).includes('powers'));
    assert.equal((await call(`/checkin/rosters/${roster.id}/players/${person}`,player,'PUT',{checkedIn:true})).status,403);assert.equal((await call(`/checkin/rosters/${roster.id}/players/${person}/active`,player,'PUT',{active:false})).status,403);
    const upload=await fetch(base+'/api/checkin/photo',{method:'PUT',headers:{cookie:player,'content-type':'image/jpeg','x-checkin-context':info.contextKey},body:await examplePhoto()});assert.equal(upload.status,200);const photo=(await upload.json()).checkin.player.photoId;
    assert.equal((await call('/photos/'+photo)).status,401);assert.equal((await call('/photos/'+photo,other)).status,403);assert.equal((await call('/photos/'+photo,gm)).headers.get('content-type'),'image/jpeg');assert.equal((await call('/photos/'+photo,player)).status,200);
    const large=await fetch(base+'/api/checkin/photo',{method:'PUT',headers:{cookie:player,'content-type':'image/jpeg','x-checkin-context':info.contextKey},body:Buffer.alloc(513*1024)});assert.equal(large.status,413);
    assert.equal((await call(`/checkin/rosters/${roster.id}/players/${person}/active`,gm,'PUT',{active:false})).status,200);assert.equal((await(await call('/checkin',player)).json()).checkin,null);assert.ok(!(await(await call('/login/players')).json()).names.includes('Ny gäst'));assert.equal((await call('/photos/'+photo,player)).status,403);
    const stale=await fetch(base+'/api/checkin/photo',{method:'PUT',headers:{cookie:player,'content-type':'image/jpeg','x-checkin-context':info.contextKey},body:await examplePhoto()});assert.equal(stale.status,409);assert.equal(f.store.one<{n:number}>('SELECT count(*) n FROM photo_assets')!.n,1);
    assert.equal((await call(`/checkin/rosters/${roster.id}/players/${person}/active`,gm,'PUT',{active:true})).status,200);assert.equal((await(await call('/checkin',player)).json()).checkin.player.photoId,photo);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.store.close();}
});

test('avaktiverade föranmälda lämnar plats för ersättare utan att deras konton raderas',()=>{
  const f=fixture();seedLibrary(f.store);try{
    const roster=createRoster(f.store,{name:'Full lista med återbud',mode:'live'});const accounts=f.store.all<{id:string;name:string}>('SELECT id,name FROM users WHERE admin=0 LIMIT 25');for(const account of accounts)addRosterPlayer(f.store,roster.id,{name:account.name});assert.equal(arrivals(f.store,roster.id).filter(p=>p.active).length,25);
    setArrivalActive(f.store,roster.id,accounts[0]!.id,false);const replacement=addRosterPlayer(f.store,roster.id,{name:'Sen ersättare',pin:'6543'});assert.equal(arrivals(f.store,roster.id).length,26);assert.equal(arrivals(f.store,roster.id).filter(p=>p.active).length,25);assert.ok(arrivals(f.store,roster.id).find(p=>p.id===replacement)!.active);assert.ok(f.store.one('SELECT id FROM users WHERE id=?',accounts[0]!.id));assert.throws(()=>addRosterPlayer(f.store,roster.id,{name:'En till',pin:'6543'}));
  }finally{f.store.close();}
});

test('GM:s gemensamma kamerastation visar namn/foton/status och kan checka in valfri aktiv deltagare utan spelar-PIN',async()=>{
  const f=fixture();setLiveGame(f.store,f.gm,null);const list=createRoster(f.store,{name:'iPad vid entrén',mode:'live'});const playerId=addRosterPlayer(f.store,list.id,{name:'Anländer nu',pin:'5432'});openLobby(f.store,list.id,true);
  const server=createApp(f.store).listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  async function call(path:string,cookie='',method='GET',body?:unknown){return fetch(base+'/api'+path,{method,headers:{cookie,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});}
  async function login(name:string,pin:string){const res=await call('/login','','POST',{name,pin});return res.headers.get('set-cookie')!.split(';')[0]!;}
  try{
    const gm=await login('GM','2468');const player=await login('Anländer nu','5432');assert.equal((await call('/checkin/camera',player)).status,403);assert.equal((await call('/checkin?userId='+playerId,player)).status,403);
    const board=await(await call('/checkin/camera',gm)).json();assert.equal(board.rosterId,list.id);assert.equal(board.players.length,1);assert.equal(board.players[0].checkedIn,false);assert.ok(!JSON.stringify(board).includes('powers'));
    const info=(await(await call('/checkin?userId='+playerId,gm)).json()).checkin;
    const blocked=await fetch(base+'/api/checkin/photo',{method:'PUT',headers:{cookie:player,'content-type':'image/jpeg','x-checkin-context':info.contextKey,'x-player-id':playerId},body:await examplePhoto()});assert.equal(blocked.status,403);
    const saved=await fetch(base+'/api/checkin/photo',{method:'PUT',headers:{cookie:gm,'content-type':'image/jpeg','x-checkin-context':info.contextKey,'x-player-id':playerId},body:await examplePhoto()});assert.equal(saved.status,200);const result=(await saved.json()).checkin;assert.equal(result.player.userId,playerId);assert.equal(result.player.checkedIn,true);assert.equal(result.player.byGm,true);
    const after=await(await call('/checkin/camera',gm)).json();assert.equal(after.players[0].photoId,result.player.photoId);assert.equal(after.players[0].checkedIn,true);assert.equal(liveGameId(f.store),null);assert.equal(setupData(f.store).preparations.length,0);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.store.close();}
});

test('GM spelarpreview är filtrerad, utan läseffekter och skriver bara med testbehörighet',async()=>{
  const f=fixture();const server=createApp(f.store).listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/api`;
  async function call(path:string,cookie='',method='GET',body?:unknown){return fetch(base+path,{method,headers:{cookie,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});}
  async function login(name:string,pin:string){const res=await call('/login','','POST',{name,pin});return res.headers.get('set-cookie')!.split(';')[0]!;}
  try{
    const gm=await login('GM','2468'),player=await login('Charlie','1103');const role=f.state.roles[2]!;const power=role.powers[0]!;
    const prefix=`/games/${f.id}/preview/${role.id}`;
    setRoleFlags(f.store,f.id,f.gm,role.id,{blocked:true,notes:'SECRET',roundNotes:'SECRET',morningNotes:'SECRET',summoned:true});
    const room=gameView(f.store,f.id,f.player(2)).rooms.find(r=>r.kind==='gm')!;
    postMessage(f.store,f.id,f.gm,room.id,'Hej från GM',randomUUID());
    const revision=loadGame(f.store,f.id).revision.id;
    assert.equal((await call(prefix)).status,401);assert.equal((await call(prefix,player)).status,403);
    const view=await (await call(prefix,gm)).json();assert.deepEqual(view,gameView(f.store,f.id,f.player(2)));
    assert.ok(!JSON.stringify(view).includes('SECRET'));assert.equal(view.roles.length,1);assert.equal(view.roles[0].blocked,false);
    assert.equal((await call(prefix+'/rooms/'+room.id+'/messages',gm)).status,200);
    assert.equal(loadGame(f.store,f.id).revision.id,revision);assert.equal(f.store.all('SELECT * FROM room_reads').length,0);
    const other=gameView(f.store,f.id,f.gm).rooms.find(r=>r.kind==='gm'&&!r.roleIds.includes(role.id))!;
    assert.equal((await call(prefix+'/rooms/'+other.id+'/messages',gm)).status,403);
    const action=`${prefix}/powers/${power.id}/action`;
    assert.equal((await call(action,gm,'POST',{value:'Ingen',revision})).status,400);
    assert.equal((await call(action,gm,'POST',{value:'Ingen',write:true,revision})).status,409,'Möte tillåter inte nattval');
    setPhase(f.store,f.id,f.gm,1);
    const rev=loadGame(f.store,f.id).revision.id;
    assert.equal((await call(action,gm,'POST',{value:'Ingen',write:true,revision})).status,409,'Gammal revision får inte skriva');
    assert.equal((await call(action,player,'POST',{value:'Ingen',write:true,revision:rev})).status,403);
    assert.equal((await call(action,gm,'POST',{value:'Ingen',write:true,revision:rev})).status,200,'Hemlig blockering hindrar inte val');
    const chat=prefix+'/rooms/'+room.id+'/messages';
    const msg=await call(chat,gm,'POST',{body:'Som Charlie',clientId:randomUUID(),write:true,revision:loadGame(f.store,f.id).revision.id});assert.equal(msg.status,200);
    const sent=(await msg.json()).result;assert.equal(sent.senderId,role.userId);assert.equal(sent.admin,false);
    assert.equal((await call(prefix+'/rooms/'+other.id+'/messages',gm,'POST',{body:'Fel rum',clientId:randomUUID(),write:true,revision:loadGame(f.store,f.id).revision.id})).status,403);
    setPhase(f.store,f.id,f.gm,2);setResponse(f.store,f.id,f.gm,role.id,power.id,'HEMLIGT BESKED','Ingen');
    assert.ok(!JSON.stringify(await (await call(prefix,gm)).json()).includes('HEMLIGT BESKED'));
    setPhase(f.store,f.id,f.gm,3);
    assert.ok(!JSON.stringify(await (await call(prefix,gm)).json()).includes('HEMLIGT BESKED'),'Inkallning döljer besked');
    setRoleFlags(f.store,f.id,f.gm,role.id,{summoned:false});
    assert.ok(JSON.stringify(await (await call(prefix,gm)).json()).includes('HEMLIGT BESKED'));
    const group=gameView(f.store,f.id,f.player(0)).rooms.find(r=>r.kind==='group')!;
    assert.equal((await call(`/games/${f.id}/preview/${f.state.roles[0]!.id}/rooms/${group.id}/messages`,gm,'POST',{body:'Stängt',clientId:randomUUID(),write:true,revision:loadGame(f.store,f.id).revision.id})).status,409);
    const chronicle=`${prefix}/rooms/chronicle/messages`;assert.equal((await call(chronicle,gm)).status,403);
    setRoleFlags(f.store,f.id,f.gm,role.id,{alive:false});assert.equal((await call(chronicle,gm)).status,200);
    f.store.run("UPDATE games SET mode='live' WHERE id=?",f.id);
    assert.equal((await call(prefix,gm)).status,200);
    assert.equal((await call(action,gm,'POST',{value:'Ingen',write:true,revision:loadGame(f.store,f.id).revision.id})).status,403);
    assert.equal((await call(chat,gm,'POST',{body:'Skarpt',clientId:randomUUID(),write:true,revision:loadGame(f.store,f.id).revision.id})).status,403);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.store.close();}
});

test('offentliga rollnamn är ett GM-styrt partival, hemligt som standard och serverfiltrerat även i preview',async()=>{
  const f=fixture();const server=createApp(f.store).listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/api`;
  async function call(path:string,cookie='',method='GET',body?:unknown){return fetch(base+path,{method,headers:{cookie,...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});}
  async function login(name:string,pin:string){const res=await call('/login','','POST',{name,pin});return res.headers.get('set-cookie')!.split(';')[0]!;}
  try{
    const gm=await login('GM','2468'),player=await login('Charlie','1103');const role=f.state.roles[2]!;const target=f.state.roles[0]!;
    const path=`/games/${f.id}`,setting=path+'/public-role-names',preview=path+'/preview/'+role.id;
    const original=f.store.one<{state_json:string}>('SELECT state_json FROM revisions WHERE id=?',loadGame(f.store,f.id).revision.id)!.state_json;
    assert.equal(parseState(original).publicRoleNames,false);
    assert.equal(f.store.one<{state_json:string}>('SELECT state_json FROM revisions WHERE id=?',loadGame(f.store,f.id).revision.id)!.state_json,original,'Äldre snapshots skrivs inte om');
    const hidden=await (await call(path,player)).json();assert.equal(hidden.game.publicRoleNames,false);assert.ok(hidden.targets.every((t:object)=>!('roleName' in t)));
    assert.throws(()=>setPublicRoleNames(f.store,f.id,f.player(2),true));
    assert.equal((await call(setting,'','PUT',{enabled:true})).status,401);
    assert.equal((await call(setting,player,'PUT',{enabled:true})).status,403);
    assert.equal((await call(setting,gm,'PUT',{enabled:'true'})).status,400);
    const other=createGame(f.store,f.gm,'Annat djungelparti','test',demoState(f.store,8));
    const before=loadGame(f.store,f.id).revision.id;
    assert.equal((await call(setting,gm,'PUT',{enabled:true})).status,200);
    const enabledRevision=loadGame(f.store,f.id).revision.id;
    const visible=await (await call(path,player)).json();assert.equal(visible.game.publicRoleNames,true);
    assert.deepEqual(visible.targets.map((t:{roleName:string})=>t.roleName),f.state.roles.map(r=>r.name));
    assert.equal(visible.roles.length,1);assert.equal(visible.roles[0].gmHint,'');
    assert.ok(visible.targets.every((t:object)=>!('team' in t)&&!('summary' in t)&&!('powers' in t)));
    assert.deepEqual(await (await call(preview,gm)).json(),visible);
    assert.equal(gameView(f.store,other,f.gm).game.publicRoleNames,false,'Inställningen hör till partiet, inte temat');
    navigate(f.store,f.id,f.gm,'back',enabledRevision);assert.equal(gameView(f.store,f.id,f.player(2)).game.publicRoleNames,false);
    navigate(f.store,f.id,f.gm,'forward',before);assert.equal(gameView(f.store,f.id,f.player(2)).game.publicRoleNames,true);
    setPhase(f.store,f.id,f.gm,1);
    assert.equal((await call(`${path}/roles/${role.id}/powers/${role.powers[0]!.id}/action`,player,'POST',{value:'Lejonet (Alex)',targetId:target.id})).status,200);
    assert.equal(gameView(f.store,f.id,f.player(2)).roles[0]!.powers[0]!.action!.value,target.player,'Inlämning sparar identitet, inte en offentlig etikett');
    setPhase(f.store,f.id,f.gm,3);advanceRound(f.store,f.id,f.gm);assert.equal(gameView(f.store,f.id,f.player(2)).game.publicRoleNames,true);
    assert.equal((await call(setting,gm,'PUT',{enabled:false})).status,200);
    const restored=await (await call(preview,gm)).json();assert.equal(restored.game.publicRoleNames,false);assert.ok(restored.targets.every((t:object)=>!('roleName' in t)));
    jumpToRevision(f.store,f.id,f.gm,enabledRevision);assert.equal(gameView(f.store,f.id,f.player(2)).game.publicRoleNames,true);
    assert.ok(gameLog(f.store,f.id,f.gm).some(e=>e.label==='Rollnamn är hemliga'));
    f.store.run("UPDATE games SET mode='live' WHERE id=?",f.id);
    assert.equal((await call(setting,gm,'PUT',{enabled:false})).status,200,'Inställningen finns även i skarpa partier');
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));f.store.close();}
});
