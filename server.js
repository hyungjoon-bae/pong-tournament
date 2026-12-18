const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: true } });
app.use(express.static("public"));

const rooms = new Map();
const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 10;
const WIN_SCORE = 5;

function code() { return crypto.randomBytes(3).toString("hex").toUpperCase(); }
function shuffle(a) {
  const x = [...a];
  for (let i=x.length-1;i>0;i--) { const j=Math.floor(Math.random()*(i+1)); [x[i],x[j]]=[x[j],x[i]]; }
  return x;
}
function cleanName(s) { return String(s || "").trim().replace(/[<>]/g,"").slice(0,14); }

function publicRoom(r) {
  return {
    code:r.code, adminId:r.adminId, started:r.started, players:r.players.map(p=>({id:p.id,name:p.name,online:p.online})),
    bracket:r.bracket, currentMatch:r.currentMatch ? {
      id:r.currentMatch.id, round:r.currentMatch.round, label:r.currentMatch.label,
      players:r.currentMatch.players.map(p=>({id:p.id,name:p.name})),
      score:r.currentMatch.score, status:r.currentMatch.status, winner:r.currentMatch.winner,
      ball:r.currentMatch.ball, paddles:r.currentMatch.paddles
    } : null,
    standings:r.standings, lastMatch:r.lastMatch, finished:r.finished, notice:r.notice
  };
}
function emitRoom(r) { io.to(r.code).emit("room", publicRoom(r)); }
function getPlayer(r,id) { return r.players.find(p=>p.id===id); }
function matchObj(round,label,a,b,stage) {
  return {id:crypto.randomUUID(),round,label,players:[a,b],stage,score:[0,0],status:"waiting",winner:null,
    ball:{x:0.5,y:0.5,vx:0.008*(Math.random()<.5?-1:1),vy:(Math.random()-.5)*0.008},
    paddles:[0.5,0.5],lastHit:-1,interval:null};
}
function makeTournament(r) {
  const entrants=shuffle(r.players.map(p=>({id:p.id,name:p.name})));
  // Two preliminary matches; six players receive random byes into the quarterfinals.
  const prelimPlayers=entrants.slice(0,4), byes=entrants.slice(4);
  r.queue=[];
  r.prelimLosers=[];
  r.qfLosers=[];
  r.sfLosers=[];
  r.winners=[];
  r.bracket={preliminary:[],quarterfinals:[],semifinals:[],final:[],thirdPlace:[],fifthPlace:[],byes:byes.map(p=>p.name)};
  r.prelimPairs=[[prelimPlayers[0],prelimPlayers[1]],[prelimPlayers[2],prelimPlayers[3]]];
  r.prelimPairs.forEach((pair,i)=>r.queue.push(matchObj("예선",`예선 ${i+1}`,pair[0],pair[1],"prelim")));
  r.advancers=[...byes];
  r.stage="prelim";
  r.notice="랜덤 대진표가 완성됐어요. 방장이 첫 경기를 시작해 주세요.";
  r.started=true;
}
function scheduleStage(r, stage, pairs, round, labels) {
  pairs.forEach((pair,i)=>r.queue.push(matchObj(round,labels[i],pair[0],pair[1],stage)));
}
function prepareNextStage(r) {
  if (r.queue.length) return;
  if (r.stage==="prelim") {
    const q=shuffle(r.advancers);
    r.stage="qf";
    scheduleStage(r,"qf",[[q[0],q[1]],[q[2],q[3]],[q[4],q[5]],[q[6],q[7]]],"8강",["8강 1","8강 2","8강 3","8강 4"]);
  } else if (r.stage==="qf") {
    const a=shuffle(r.qfWinners), b=shuffle(r.qfLosers);
    r.stage="sf";
    scheduleStage(r,"sf",[[a[0],a[1]],[a[2],a[3]]],"4강",["4강 1","4강 2"]);
    r.consolationPairs=[[b[0],b[1]],[b[2],b[3]]];
  } else if (r.stage==="sf") {
    const finalists=r.sfWinners;
    r.stage="final";
    scheduleStage(r,"final",[[finalists[0],finalists[1]]],"결승",["결승"]);
    scheduleStage(r,"third",[[r.sfLosers[0],r.sfLosers[1]]],"3·4위전",["3·4위 결정전"]);
    scheduleStage(r,"fifth",r.consolationPairs,"5~8위전",["5~8위전 A","5~8위전 B"]);
  } else if (r.stage==="final") {
    // The final was queued alongside the placement matches. Wait until all three have completed.
    const fin=r.finalResult, third=r.thirdResult, fifth=r.fifthWinners;
    if (fin && third && fifth && fifth.length===2) {
      r.standings=[
        {rank:1,...fin.winner},{rank:2,...fin.loser},
        {rank:3,...third.winner},{rank:4,...third.loser},
        {rank:5,...fifth[0]}
      ];
      r.finished=true; r.notice="토너먼트 종료! 최종 1~5위가 확정됐어요.";
    }
  }
}
function startCurrent(r) {
  if (r.currentMatch || r.finished) return false;
  if (!r.queue.length) prepareNextStage(r);
  if (!r.queue.length) return false;
  r.currentMatch=r.queue.shift();
  const m=r.currentMatch;
  m.status="playing"; m.score=[0,0]; m.paddles=[0.5,0.5];
  m.ball={x:0.5,y:0.5,vx:(Math.random()<.5?-1:1)*0.007,vy:(Math.random()-.5)*0.006};
  m.lastHit=-1;
  m.interval=setInterval(()=>tick(r),1000/30);
  r.notice=`${m.label} 진행 중`;
  emitRoom(r);
  return true;
}
function finishMatch(r, winnerIndex) {
  const m=r.currentMatch; if (!m || m.status!=="playing") return;
  clearInterval(m.interval);
  m.status="done";
  m.winner=m.players[winnerIndex].id;
  const winner=m.players[winnerIndex], loser=m.players[1-winnerIndex];
  if (m.stage==="prelim") { r.advancers.push(winner); r.prelimLosers.push(loser); }
  if (m.stage==="qf") { (r.qfWinners ||= []).push(winner); r.qfLosers.push(loser); }
  if (m.stage==="sf") { (r.sfWinners ||= []).push(winner); r.sfLosers.push(loser); }
  if (m.stage==="final") r.finalResult={winner,loser};
  if (m.stage==="third") r.thirdResult={winner,loser};
  if (m.stage==="fifth") (r.fifthWinners ||= []).push(winner);
  r.lastMatch={label:m.label,winner:winner.name,loser:loser.name,score:[...m.score]};
  r.currentMatch=null;
  r.notice=`${winner.name} 승리! ${loser.name} 패배.`;
  // All three placement tracks may finish in any order; finalise once every result exists.
  if (r.finalResult && r.thirdResult && r.fifthWinners && r.fifthWinners.length===2) {
    const fifthMatch=matchObj("5·6위전","5위 결정전",r.fifthWinners[0],r.fifthWinners[1],"fifthFinal");
    r.queue.unshift(fifthMatch);
  }
  if (m.stage==="fifthFinal") {
    r.fifthFinalResult={winner,loser};
    r.standings=[
      {rank:1,...r.finalResult.winner},{rank:2,...r.finalResult.loser},
      {rank:3,...r.thirdResult.winner},{rank:4,...r.thirdResult.loser},
      {rank:5,...winner}
    ];
    r.finished=true; r.notice="토너먼트 종료! 최종 1~5위가 확정됐어요.";
  }
  emitRoom(r);
}
function tick(r) {
  const m=r.currentMatch; if (!m || m.status!=="playing") return;
  const b=m.ball;
  b.x+=b.vx; b.y+=b.vy;
  if (b.y<0.025 || b.y>0.975) { b.y=Math.max(.025,Math.min(.975,b.y)); b.vy*=-1; }
  // Paddles are on left and right edges. A hit increases speed.
  if (b.x<0.075 && b.vx<0) {
    if (Math.abs(b.y-m.paddles[0])<0.14) { b.x=.075; b.vx=Math.min(.022,Math.abs(b.vx)*1.12); b.vy+=(b.y-m.paddles[0])*.018; }
    else { m.score[1]++; if(m.score[1]>=WIN_SCORE) return finishMatch(r,1); resetBall(m,1); }
  }
  if (b.x>0.925 && b.vx>0) {
    if (Math.abs(b.y-m.paddles[1])<0.14) { b.x=.925; b.vx=-Math.min(.022,Math.abs(b.vx)*1.12); b.vy+=(b.y-m.paddles[1])*.018; }
    else { m.score[0]++; if(m.score[0]>=WIN_SCORE) return finishMatch(r,0); resetBall(m,0); }
  }
  b.vy=Math.max(-.018,Math.min(.018,b.vy));
  if (Math.random()<.015) b.vy+=(Math.random()-.5)*.0015;
  io.to(r.code).emit("game", {matchId:m.id,ball:b,score:m.score,paddles:m.paddles});
}
function resetBall(m, toward) {
  m.ball={x:.5,y:.5,vx:(toward===0?1:-1)*(.007+Math.random()*.002),vy:(Math.random()-.5)*.008};
}

io.on("connection", socket=>{
  socket.on("createRoom", ({name}, cb={})=>{
    let c=code(); while(rooms.has(c)) c=code();
    const p={id:socket.id,name:cleanName(name)||"방장",online:true};
    const r={code:c,adminId:socket.id,players:[p],started:false,currentMatch:null,queue:[],bracket:null,standings:[],finished:false,notice:"참가자를 기다리는 중이에요."};
    rooms.set(c,r); socket.join(c); socket.data.room=c;
    cb({ok:true,code:c,admin:true}); emitRoom(r);
  });
  socket.on("joinRoom", ({code:c,name}, cb={})=>{
    c=String(c||"").toUpperCase().trim(); const r=rooms.get(c);
    if(!r) return cb({ok:false,error:"방을 찾을 수 없어요."});
    if(r.started) return cb({ok:false,error:"이미 게임이 시작된 방이에요."});
    const nm=cleanName(name); if(!nm) return cb({ok:false,error:"이름을 입력해 주세요."});
    if(r.players.some(p=>p.name.toLowerCase()===nm.toLowerCase())) return cb({ok:false,error:"이미 사용 중인 이름이에요."});
    if(r.players.length>=MAX_PLAYERS) return cb({ok:false,error:"참가 인원이 가득 찼어요."});
    const p={id:socket.id,name:nm,online:true}; r.players.push(p);
    socket.join(c); socket.data.room=c; cb({ok:true,code:c,admin:false}); emitRoom(r);
  });
  socket.on("rejoinRoom", ({code:c,name},cb={})=>{
    c=String(c||"").toUpperCase(); const r=rooms.get(c);
    if(!r) return cb({ok:false,error:"방이 만료됐거나 존재하지 않아요."});
    const p=r.players.find(x=>x.name===cleanName(name));
    if(!p) return cb({ok:false,error:"해당 이름의 참가자를 찾을 수 없어요."});
    const old=p.id; p.id=socket.id; p.online=true;
    if(r.adminId===old) r.adminId=socket.id;
    const collections=[r.advancers,r.prelimLosers,r.qfWinners,r.qfLosers,r.sfWinners,r.sfLosers,r.prelimPairs,r.consolationPairs,r.queue];
    for(const collection of collections||[]) {
      const walk=v=>{ if(!v)return; if(Array.isArray(v)){v.forEach(walk);return;} if(typeof v==="object"){if(v.id===old)v.id=socket.id; Object.values(v).forEach(walk);} };
      walk(collection);
    }
    if(r.currentMatch) { const i=r.currentMatch.players.findIndex(x=>x.name===p.name); if(i>=0) r.currentMatch.players[i].id=socket.id; }
    socket.join(c); socket.data.room=c; cb({ok:true,code:c,admin:r.adminId===socket.id}); emitRoom(r);
  });
  socket.on("startTournament",()=>{
    const r=rooms.get(socket.data.room); if(!r||r.adminId!==socket.id||r.started||r.players.length!==MAX_PLAYERS||r.players.some(p=>!p.online)) return;
    makeTournament(r); emitRoom(r);
  });
  socket.on("startNextMatch",()=>{
    const r=rooms.get(socket.data.room); if(!r||r.adminId!==socket.id||!r.started||r.currentMatch||r.finished) return;
    startCurrent(r);
  });
  socket.on("paddle",({y})=>{
    const r=rooms.get(socket.data.room); if(!r||!r.currentMatch||r.currentMatch.status!=="playing") return;
    const i=r.currentMatch.players.findIndex(p=>p.id===socket.id);
    if(i<0) return;
    r.currentMatch.paddles[i]=Math.max(.08,Math.min(.92,Number(y)||.5));
  });
  socket.on("disconnect",()=>{
    const r=rooms.get(socket.data.room); if(!r) return;
    const p=getPlayer(r,socket.id); if(p) p.online=false;
    emitRoom(r);
    if(r.players.every(x=>!x.online) && !r.started) rooms.delete(r.code);
  });
});

server.listen(PORT,()=>console.log(`Pong tournament listening on ${PORT}`));
