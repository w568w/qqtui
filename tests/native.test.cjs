const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {QqResources}=require('../bridge/qq-resources.cjs');
const { NativeBridge, nativePeer, message } = require('../bridge/native.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqtui-native-test-'));

  const endpoint = process.platform === 'win32'
    ? "\\\\.\\pipe\\" + path.basename(dir)
    : path.join(dir, 'bridge.sock');
  const b = new NativeBridge(endpoint, {stateDir:dir});
  const journals=[b.journalStore];
  t.after(async()=>{for(const journal of journals)await journal.close();fs.rmSync(dir,{recursive:true,force:true});});
  b.account = '123'; b.phase = 'ready';
  b.presentation.speech=async()=>({state:'allowed',scope:'none',reason:'',until:null});
  b.session = { getMSFService: () => ({ getServerTime: () => '1700000000' }) };
  let count = 0;
  b.msg = {
    generateMsgUniqueId: () => '90071992547409931',
    sendMsg: async () => { count++; return { result: 0 }; },
  };
  return { b, count: () => count, dir,journals };
}
const peer = { chat_type: 1, uid: 'u_self' };
test('quick login uses only the selected saved account and submits once', async t => {
  const {b}=fixture(t);b.phase='login';b.options.expectedAccount='123';
  const attempts=[];let msfStatus=3;let callbacks;let connects=0;
  b.wrapper={NodeIKernelLoginService:{get:()=>({
    getLoginList:async()=>({result:0,LocalLoginInfoList:[{uin:'456',isQuickLogin:true},{uin:'123',isQuickLogin:true}]}),
    getMsfStatus:()=>msfStatus,
    addKernelLoginListener:value=>{callbacks=value;},
    connect:()=>{connects++;},
    quickLoginWithUin:async uin=>{attempts.push(uin);return{result:0};},
  })}};
  assert.deepEqual(await b.call('host.login',{account:'123'},{}),{attempted:false,pending:true});
  assert.deepEqual(attempts,[]);
  msfStatus=0;
  assert.deepEqual(await b.call('host.login',{account:'123'},{}),{attempted:false,pending:true});
  msfStatus=1;
  assert.deepEqual(await b.call('host.login',{account:'123'},{}),{attempted:true});
  await b.call('host.login',{account:'123'},{});
  assert.deepEqual(attempts,['123']);
  assert.equal(connects,1);
  callbacks.onLoginConnected();
  msfStatus=3;
  assert.deepEqual(await b.call('host.login',{account:'123'},{}),{attempted:false,pending:true});
  callbacks.onLoginDisConnected();
  msfStatus=0;
  assert.deepEqual(await b.call('host.login',{account:'123'},{}),{attempted:false,pending:true});
  callbacks.onLoginConnected();
  b.quickLoginAttempt=null;
  b.wrapper.NodeIKernelLoginService.get=()=>({getLoginList:async()=>({result:0,LocalLoginInfoList:[{uin:'123',isQuickLogin:true}]}),getMsfStatus:()=>0,quickLoginWithUin:async()=>({result:'1006511',loginErrorInfo:{errMsg:'网络未连接'}})});
  await assert.rejects(b.call('host.login',{account:'123'},{}),/网络未连接.*1006511/);
  await assert.rejects(b.call('host.login',{account:'456'},{}),/does not belong/);
  b.quickLoginAttempt=null;
  b.wrapper.NodeIKernelLoginService.get=()=>({getLoginList:async()=>({result:0,LocalLoginInfoList:[{uin:'123',isQuickLogin:false}]}),getMsfStatus:()=>0,quickLoginWithUin:()=>assert.fail()});
  assert.deepEqual(await b.call('host.login',{account:'123'},{}),{attempted:false});
});
test('group file pages reject unrelated callbacks and cancel with the session', async t => {
  const {b}=fixture(t);const group={chat_type:2,uid:'1234'};let parameters;
  b.session.getRichMediaService=()=>({getGroupFileList:async(...args)=>{parameters=args;return{result:0,reqId:7};}});
  const request=b.call('files.list',{account:'123',peer:group,folder:'folder',start:100},{});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(parameters[0],'1234');assert.equal(parameters[1].folderId,'folder');assert.equal(parameters[1].startIndex,100);
  await assert.rejects(b.call('files.list',{account:'123',peer:group},{}),/正在读取/);
  b.groupFileRequest.update({reqId:6,isEnd:true,item:[]});
  b.groupFileRequest.update({reqId:7,isEnd:true,item:[{peerId:'999',fileInfo:{parentFolderId:'folder'}}]});
  b.groupFileRequest.update({reqId:7,isEnd:false,nextIndex:102,item:[
    {peerId:'1234',fileInfo:{fileId:'f',fileModelId:'90071992547409933',fileName:'文档.pdf',fileSize:'9007199254740993',parentFolderId:'folder',uploaderName:'Alice'}},
    {peerId:'1234',folderInfo:{folderId:'d',folderName:'目录',parentFolderId:'folder'}},
  ]});
  const result=await request;
  assert.equal(result.items[0].model_id,'90071992547409933');assert.equal(result.items[0].size,'9007199254740993');assert.equal(result.items[1].folder,true);assert.equal(result.next,102);
  assert.equal(b.groupFileRequest,null);
  const canceled=b.call('files.list',{account:'123',peer:group},{});
  assert.equal(parameters[1].folderId,'/');
  b.unsubscribe(true);
  await assert.rejects(canceled,/session changed/);
  assert.equal(b.groupFileRequest,null);
  await assert.rejects(b.call('files.list',{account:'123',peer},{}),/仅适用于群聊/);
});
test('group files download by native model ID with shared progress, completion and cancellation', async t => {
  const {b,dir}=fixture(t);const group={chat_type:2,uid:'1234'};
  b.clients.add({subscribed:true,destroyed:true});
  let callback,downloads=0;const events=[];const file=path.join(dir,'document.pdf');
  b.msg.addKernelMsgListener=object=>{callback=object;};
  b.recent={addKernelRecentContactListener:()=>{}};
  b.session.getGroupService=()=>({addKernelGroupListener:()=>{}});
  b.session.getProfileService=()=>({addKernelProfileListener:()=>{}});
  const info={fileId:'f',fileModelId:'90071992547409933',fileName:'document.pdf',fileSize:'1000'};
  b.session.getRichMediaService=()=>({
    downloadFileForModelId:(p,ids,destination)=>{assert.equal(p.peerUid,'1234');assert.deepEqual(ids,[info.fileModelId]);assert.equal(destination,'');downloads++;return{result:0};},
  });
  b.event=(kind,data)=>events.push({kind,...data});b.subscribe();
  const params={account:'123',peer:group,id:'f',model_id:info.fileModelId,name:info.fileName,size:info.fileSize};
  const first=b.call('files.download',params,{}),second=b.call('files.download',params,{});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(downloads,1);assert.equal(b.mediaWaiters.size,1);
  b.transfers.get(`file:${info.fileModelId}`).at-=250;
  callback.onRichMediaProgerssUpdate({commonFileInfo:info,fileProgress:'500',totalSize:'1000'});
  assert.equal(events.at(-1).transfer.direction,'download');assert.equal(events.at(-1).transfer.done,'500');assert.equal(events.at(-1).transfer.total,'1000');
  fs.writeFileSync(file,'content');
  callback.onRichMediaDownloadComplete({commonFileInfo:info,fileErrCode:'0',filePath:file});
  assert.deepEqual(await first,{path:file});assert.deepEqual(await second,{path:file});
  assert.equal(events.at(-1).transfer.finished,true);assert.equal(b.mediaWaiters.size,0);assert.equal(b.transfers.size,0);
  const failed=b.call('files.download',params,{});
  await new Promise(resolve=>setImmediate(resolve));
  callback.onRichMediaDownloadComplete({fileModelId:info.fileModelId,fileErrCode:'9',fileErrMsg:'expired'});
  await assert.rejects(failed,/expired/);assert.equal(b.mediaWaiters.size,0);
  const canceled=b.call('files.download',params,{});
  await new Promise(resolve=>setImmediate(resolve));
  b.unsubscribe(true);
  await assert.rejects(canceled,/session changed/);assert.equal(b.transfers.size,0);
  await assert.rejects(b.call('files.download',{...params,peer},{}),/仅适用于群聊/);
  await assert.rejects(b.call('files.download',{...params,id:''},{}),/Invalid group file ID/);
  await assert.rejects(b.call('files.download',{...params,model_id:''},{}),/下载标识/);
});
test('group information preserves native counts, description and membership role', async t => {
  const {b}=fixture(t);
  b.presentation.details.set('1234',{groupName:'测试群',remarkName:'备注',groupMemo:'群介绍',memberNum:42,maxMemberNum:200,ownerUin:'456'});
  b.presentation.groups.set('1234',{memberRole:3});
  const result=await b.call('groups.info',{account:'123',peer:{chat_type:2,uid:'1234'}},{});
  assert.equal(result.name,'测试群');assert.equal(result.members,'42');assert.equal(result.capacity,'200');
  assert.equal(result.role,'管理员');assert.equal(result.description,'群介绍');assert.equal(result.owner,'456');
  await assert.rejects(b.call('groups.info',{account:'123',peer},{}),/仅适用于群聊/);
});
test('file transfer progress is scoped, throttled and removed on completion', async t => {
  const {b}=fixture(t);const events=[];b.event=(kind,value)=>events.push({kind,...value});
  b.mediaWaiters.set('1:2',{name:'a.pdf'});
  b.transfer({msgId:'1',msgElementId:'2',fileProgress:'100',totalSize:'1000'});
  b.transfer({msgId:'1',msgElementId:'2',fileProgress:'200',totalSize:'1000'});
  assert.equal(events.length,1);assert.equal(events[0].transfer.direction,'download');
  assert.equal(events[0].transfer.done,'100');
  b.transfer({msgId:'9',msgElementId:'2',fileProgress:'300'});assert.equal(events.length,1);
  b.transfer({msgId:'1',msgElementId:'2'},true);
  assert.equal(events.at(-1).transfer.finished,true);assert.equal(b.transfers.size,0);
  b.receipts.set('r',{account:'123',native_id:'3',state:'submitted',request_id:'r',peer});
  b.transfer({msgId:'3',msgElementId:'4',fileProgress:'50',totalSize:'100'});
  assert.equal(events.at(-1).transfer.direction,'upload');
  await b.settle({...b.receipts.get('r'),state:'failed'});
  assert.equal(events.at(-2).transfer.finished,true);assert.equal(b.transfers.size,0);
});
test('older quoted messages resolve by ID and by exact native sequence', async t => {
  const {b}=fixture(t);
  const original={msgId:'90071992547409933',msgSeq:'18446744073709551613',chatType:1,peerUid:'u_self',elements:[{textElement:{content:'older original'}}]};
  const source={msgId:'90071992547409934',chatType:1,peerUid:'u_self',elements:[{replyElement:{replayMsgId:original.msgId,replayMsgSeq:original.msgSeq}}]};
  let sequences=0;
  b.msg.getMsgsByMsgId=async(_peer,ids)=>({result:0,msgList:ids[0]===source.msgId?[source]:ids[0]===original.msgId?[original]:[]});
  b.msg.getSingleMsg=async(_peer,seq)=>{sequences++;assert.equal(seq,original.msgSeq);return{result:0,msgList:[original]};};
  const byID=await b.call('messages.quote',{account:'123',peer,id:source.msgId},{});
  assert.equal(byID.messages[0].text,'older original');assert.equal(sequences,0);
  source.elements[0].replyElement.replayMsgId='0';
  const normalized=message(source,'123');assert.equal(normalized.reply_to,null);assert.equal(normalized.reply_seq,original.msgSeq);
  const bySeq=await b.call('messages.quote',{account:'123',peer,id:source.msgId},{});
  assert.equal(bySeq.messages[0].id,original.msgId);assert.equal(sequences,1);
  assert.deepEqual((await b.call('messages.quote',{account:'123',peer,id:original.msgId},{})).messages,[]);
  await assert.rejects(b.call('messages.quote',{account:'other',peer,id:source.msgId},{}),/Account changed/);

});
test('QQ faces use local upstream assets and retain a text fallback', t => {
  const {dir} = fixture(t);
  fs.writeFileSync(path.join(dir, '14.png'), 'asset');
  const raw = {msgId:'1',chatType:1,peerUid:'u_self',elements:[{elementId:'2',faceElement:{faceIndex:14,faceText:'微笑'}}]};
  const face = message(raw, '123', new QqResources({emojiDir:dir}));
  assert.equal(face.text, '[微笑]');
  assert.equal(face.attachments[0].kind, 'emoji');
  assert.equal(face.attachments[0].path, path.join(dir, '14.png'));
  assert.equal(message(raw, '123').attachments.length, 0);
  raw.elements[0].faceElement.faceIndex = '../14';
  assert.equal(message(raw, '123', new QqResources({emojiDir:dir})).attachments.length, 0);
});
test('peer validation excludes unimplemented scene types before native calls', () => {
  assert.throws(() => nativePeer({ chat_type: 7, uid: '0' }));
  assert.throws(() => nativePeer({ chat_type: 1, uid: '' }));
  assert.equal(nativePeer(peer).peerUid, 'u_self');
});
test('native IDs remain exact; controls are rendered as inert text', () => {
  const m = message({ msgId: '90071992547409931', chatType: 1, peerUid: 'u_self', senderUin: '123', elements: [{ textElement: { content: '\x1b]52;c;foo\x07中文👨‍👩‍👧‍👦' } }] }, '123');
  assert.equal(m.id, '90071992547409931');
  assert.equal(m.is_self, true);
  assert.ok(!m.text.includes('\x1b'));
});
test('recalled native history is redacted without a prior live recall event', () => {
  const raw = { msgId: '7697460219897322940', msgSeq: '687', chatType: 1, peerUid: 'u_self', elements: [
    { grayTipElement: { subElementType: 1, revokeElement: { wording: '因为有错别字。\t' } } },
    { textElement: { content: 'old body' } },
    { fileElement: { fileName: 'old.png', filePath: '/private/old.png' } },
    { replyElement: { replayMsgId: '123' } },
  ] };
  const m = message(raw, '123');
  assert.equal(m.recalled, true);
  assert.equal(m.text, '对方撤回了一条消息：因为有错别字。\t');
  assert.deepEqual(m.attachments, []);
  assert.equal(m.reply_to, null);
  raw.elements = [{ grayTipElement: { subElementType: 17, jsonGrayTipElement: { recentAbstract: 'system notice' } } }];
  const notice = message(raw, '123');
  assert.equal(notice.recalled, false);
  assert.equal(notice.text, 'system notice');
});
test('concurrent duplicate submissions only call native send once and survive bridge restart', async t => {
  const { b, count, dir,journals } = fixture(t);
  const p = { account: '123', epoch:b.epoch, peer, request_id: 'dedup-test', text: 'hello' };
  const [a, c] = await Promise.all([b.send(p, nativePeer(peer)), b.send(p, nativePeer(peer))]);
  assert.equal(a.native_id, c.native_id); assert.equal(count(), 1);
  const restarted = new NativeBridge(path.join(dir, 'bridge.sock'));
  journals.push(restarted.journalStore);
  restarted.account = '123';
  assert.equal((await restarted.send(p, nativePeer(peer))).state, 'unknown');
  await assert.rejects(b.send({ ...p, text: 'different' }, nativePeer(peer)), /reused/);
});
test('RPC acceptance cannot downgrade an earlier native confirmation', async t => {
  const { b } = fixture(t);
  b.clients.add({ subscribed: true, destroyed: true });
  b.msg.sendMsg = async (_id, target) => {
    b.messages([{ msgId: '90071992547409933', guildId: target.guildId, peerUid: 'u_self', chatType: 1, senderUin: '123', sendStatus: 2, elements: [] }]);
    return { result: 0 };
  };
  const r = await b.send({ epoch:b.epoch, peer, request_id: 'confirmation-race', text: 'test' }, nativePeer(peer));
  assert.equal(r.state, 'confirmed'); assert.equal(r.message_id, '90071992547409933');
});
test('NOSEQ is not promoted to confirmation', async t => {
  const { b } = fixture(t);
  b.clients.add({ subscribed: true, destroyed: true });
  const r = await b.send({ epoch:b.epoch, peer, request_id: 'noseq', text: 'test' }, nativePeer(peer));
  b.messages([{ msgId: '90071992547409933', guildId: r.native_id, peerUid: 'u_self', chatType: 1, senderUin: '123', sendStatus: 3, elements: [] }]);
  assert.equal(r.state, 'unknown');
});
test('native rejections and transport failures have different states', async t => {
  const { b } = fixture(t);
  b.msg.sendMsg = async () => ({ result: 42, errMsg: 'rejected' });
  assert.equal((await b.send({ epoch:b.epoch, peer, request_id: 'reject', text: 'test' }, nativePeer(peer))).state, 'failed');
  b.msg.sendMsg = async () => { throw new Error('connection lost'); };
  assert.equal((await b.send({ epoch:b.epoch, peer, request_id: 'lost', text: 'test' }, nativePeer(peer))).state, 'unknown');
});
test('recent snapshot preserves native order, folder entries, exact unread and pin flags', async t => {
  const { b } = fixture(t);
  const make = (id, type) => ({ contactId: id, chatType: type, peerUid: id, peerUin: id, peerName: id, unreadCnt: '999', topFlag: 1 });
  b.recent = { getRecentContactListSnapShot: async () => ({ info: { sortedContactList: ['folder', 'chat'], changedList: [make('chat', 1), { ...make('folder', 7), nestedChangedList: [make('child', 2)], nestedSortedContactList: ['child'] }] } }) };
  b.views.set(1,{sortedContactList:['folder','chat']});
  b.views.set(2,{sortedContactList:['child']});
  b.contacts.set('child',make('child',2));
  const s = await b.snapshot();
  assert.deepEqual(s.conversations.map(c => c.id), ['folder', 'chat']);
  assert.equal(s.conversations[0].children[0].id, 'child');
  assert.equal(s.conversations[1].unread, '999');
  assert.equal(s.conversations[1].pinned, true);
});
test('recent snapshot restores native attention while keeping the assistant entry normal', async t => {
  const {b}=fixture(t);
  const make=(id,extra={})=>({contactId:id,chatType:2,peerUid:id,unreadCnt:'5',shieldFlag:'1',...extra});
  const contacts=[make('friend',{chatType:1,shieldFlag:'0'}),make('group'),make('quiet',{shieldFlag:'4'}),
    make('muted-friend',{chatType:1,shieldFlag:'0',isMsgDisturb:true}),make('read',{unreadCnt:'0',atType:2}),
    make('unknown',{shieldFlag:undefined}),make('folder',{chatType:7,unreadChatCnt:'1',atType:2})];
  const child=make('child',{shieldFlag:'2',atType:2,listOfSpecificEventTypeInfosInMsgBox:[{eventTypeInMsgBox:1000,msgInfos:[{msgId:'1'}]}]});
  b.contacts.set('child',child);
  b.views.set(1,{sortedContactList:contacts.map(c=>c.contactId)});
  b.views.set(2,{sortedContactList:['child']});
  b.recent={getRecentContactListSnapShot:async()=>({info:{changedList:contacts}})};
  let snapshot=await b.snapshot();
  assert.deepEqual(snapshot.conversations.map(c=>c.attention),['notify','notify','normal','normal','normal','normal','normal']);
  assert.equal(snapshot.conversations.at(-1).children[0].attention,'important');
  child.unreadCnt='0';child.listOfSpecificEventTypeInfosInMsgBox=[];
  snapshot=await b.snapshot();
  assert.equal(snapshot.conversations.at(-1).attention,'normal');
  assert.equal(snapshot.conversations.at(-1).children[0].attention,'normal');
  child.shieldFlag='1';child.unreadCnt='5';
  snapshot=await b.snapshot();
  assert.equal(snapshot.conversations.at(-1).attention,'normal');
  assert.equal(snapshot.conversations.at(-1).children[0].attention,'notify');
  for(const type of [1000,1004,1006,1007,2000,2001]) {
    child.listOfSpecificEventTypeInfosInMsgBox=[{eventTypeInMsgBox:type,msgInfos:[{msgId:'1'}]}];
    assert.equal((await b.snapshot()).conversations.at(-1).children[0].attention,'important');
  }
  child.listOfSpecificEventTypeInfosInMsgBox=[{eventTypeInMsgBox:1000,msgInfos:[]}];
  assert.equal((await b.snapshot()).conversations.at(-1).children[0].attention,'notify');
  contacts[0].isBlock=true;
  assert.equal((await b.snapshot()).conversations[0].attention,'normal');
});
test('stale account calls never reach a native method', async t => {
  const { b, count } = fixture(t);
  await assert.rejects(b.call('messages.send', { account: '456', peer, request_id: 'wrong-account', text: 'no' }, {}), /Account changed/);
  assert.equal(count(), 0);
});
test('account switch during asynchronous preparation prevents sending',async t=>{
  const {b,count}=fixture(t);
  b.msg.getMsgsByMsgId=async()=>{
    b.account='456';
    return {msgList:[{msgId:'1',msgSeq:'1',senderUin:'123',senderUid:'u_self',msgTime:'1',msgClientSeq:'1'}]};
  };
  await assert.rejects(b.send({account:'123',epoch:b.epoch,peer,request_id:'switch-during-preparation',text:'test',reply_to:'1'},nativePeer(peer)),/Account changed/);
  assert.equal(count(),0);
});
test('device images use native file elements and device replies are rejected before sending',async t=>{
  const {b,count,dir}=fixture(t);const file=path.join(dir,'image.png');fs.writeFileSync(file,'fixture');
  const device={chat_type:8,uid:'u_device'};let elements;
  b.msg.sendMsg=async(_id,_peer,value)=>{elements=value;return{result:0};};
  const r=await b.send({account:'123',epoch:b.epoch,peer:device,request_id:'device-file',attachments:[{path:file,kind:'image',width:1,height:1}]},nativePeer(device));
  assert.equal(elements.length,1);assert.equal(elements[0].elementType,3);assert.equal(r.state,'submitted');
  await assert.rejects(b.send({account:'123',epoch:b.epoch,peer:device,request_id:'device-reply',text:'no',reply_to:'1'},nativePeer(device)),/do not support replies/);
  assert.equal(count(),0);
});
test('native recent windows retain their absolute order when paging',t=>{
  const {b}=fixture(t);
  b.applyRecentViews([{listType:1,firstContactPos:'0',sortedContactList:['a','b'],changedList:[],moreDataAtTheBottom:true}]);
  b.applyRecentViews([{listType:1,firstContactPos:'1',sortedContactList:['b','c'],changedList:[],moreDataAtTheBottom:false}]);
  assert.deepEqual(b.views.get(1).sortedContactList,['a','b','c']);
  assert.equal(b.views.get(1).firstContactPos,'0');
  b.applyRecentViews([{listType:1,firstContactPos:'0',sortedContactList:['c','a'],changedList:[],moreDataAtTheBottom:false}]);
  assert.deepEqual(b.views.get(1).sortedContactList,['c','a']);
});

test('closing the frontend retains the native recent projection for an unchanged resubscription',t=>{
 const {b}=fixture(t);b.contacts.set('a',{contactId:'a'});b.views.set(1,{sortedContactList:['a']});
 b.unsubscribe();assert.equal(b.contacts.size,1);assert.equal(b.views.get(1).sortedContactList[0],'a');
 b.unsubscribe(true);assert.equal(b.contacts.size,0);assert.equal(b.views.size,0);
});
test('profiles use the native coreInfo and baseInfo fields',async t=>{
 const {b}=fixture(t);b.session.getProfileService=()=>({getCoreAndBaseInfo:async()=>new Map([['u_member',{coreInfo:{uin:'90071992547409933',nick:'名字',remark:'备注'},baseInfo:{longNick:'签名'}}]])});
 const profile=await b.call('profiles.info',{account:'123',uid:'u_member'},{});
 assert.equal(profile.uin,'90071992547409933');assert.equal(profile.nick,'名字');assert.equal(profile.signature,'签名');
});

test('uncached group member profiles are obtained through the native detail query',async t=>{
 const {b}=fixture(t);let count=0;
 b.session.getProfileService=()=>({getCoreAndBaseInfo:async()=>new Map(),fetchUserDetailInfo:async()=>{count++;return {result:0,detail:new Map([['u_member',{simpleInfo:{coreInfo:{uin:'42',nick:'成员'},baseInfo:{longNick:'状态'}}}]])};}});
 const profile=await b.call('profiles.info',{account:'123',uid:'u_member'},{});
 assert.equal(count,1);assert.equal(profile.nick,'成员');assert.equal(b.profileWaiters.size,0);
});

test('history queries navigate around a native anchor in both directions',async t=>{
 const {b}=fixture(t);const requests=[];const raw=id=>({msgId:String(id),msgSeq:String(id),msgTime:String(id),chatType:1,peerUid:peer.uid,elements:[]});
 b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[raw(3)]});
 b.msg.getMsgs=async(_peer,id,count,older)=>{requests.push({id,count,older});return {result:0,msgList:older?[raw(2),raw(1)].slice(0,count):[raw(4),raw(5)].slice(0,count)};};
 const around=await b.call('messages.history',{account:'123',peer,around:'3',limit:5},{});
 assert.equal(around.anchor_found,true);assert.deepEqual(new Set(around.messages.map(m=>m.id)),new Set(['1','2','3','4','5']));
 assert.equal(requests[0].older,true);assert.equal(requests[1].older,false);
 const after=await b.call('messages.history',{account:'123',peer,after:'3',limit:5},{});
 assert.equal(requests.at(-1).older,false);assert.equal(after.has_after,false);
 await assert.rejects(b.call('messages.history',{account:'123',peer,before:'3',after:'3'},{}),/one decimal/);
});
test('a missing native anchor falls back to the current latest page',async t=>{
 const {b}=fixture(t);b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[]});b.msg.getAioFirstViewLatestMsgs=async()=>({result:0,msgList:[]});
 const page=await b.call('messages.history',{account:'123',peer,around:'3',limit:5},{});assert.equal(page.anchor_found,false);assert.equal(page.has_after,false);
});

test('native listeners are installed at login before a frontend subscribes',t=>{
 const {b}=fixture(t);let subscribed=0;
 b.session.getMsgService=()=>b.msg;b.session.getRecentContactService=()=>({});
 b.subscribe=()=>{subscribed++;b.active=true;};
 b.ready({selfUin:'123',selfUid:'u_self'});
 assert.equal(subscribed,1);assert.equal(b.clients.size,0);assert.equal(b.active,true);
 assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(b.journal),"active-account.json"),"utf8")).account,"123");
});

test('account changes rotate the native context and old listeners do not reactivate on returning',t=>{
 const {b}=fixture(t);const callbacks=[];let updates=0;
 b.clients.add({subscribed:true,destroyed:true});b.messages=()=>{updates++;};
 b.msg.addKernelMsgListener=handler=>{callbacks.push(handler);};
 b.recent={addKernelRecentContactListener:()=>{}};
 b.session.getMsgService=()=>b.msg;b.session.getRecentContactService=()=>b.recent;
 b.session.getGroupService=()=>({addKernelGroupListener:()=>{}});
 b.session.getProfileService=()=>({addKernelProfileListener:()=>{}});
 b.subscribe();const first=b.epoch;
 b.ready({selfUin:'456',selfUid:'u_b'});const second=b.epoch;
 b.ready({selfUin:'123',selfUid:'u_self'});
 assert.notEqual(first,second);assert.notEqual(b.epoch,first);assert.notEqual(b.epoch,second);
 callbacks[0].onRecvMsg([]);assert.equal(updates,0);
 callbacks.at(-1).onRecvMsg([]);assert.equal(updates,1);
});
test('an epoch change during message preparation prevents native submission',async t=>{
 const {b,count}=fixture(t);const epoch=b.epoch;
 b.msg.getMsgsByMsgId=async()=>{b.epoch='different';return {result:0,msgList:[{msgId:'1',msgSeq:'1',senderUin:'123',senderUid:'u_self',msgTime:'1',clientSeq:'1'}]};};
 await assert.rejects(b.send({account:'123',epoch,peer,request_id:'epoch-during-preparation',text:'test',reply_to:'1'},nativePeer(peer)),/Account changed/);
 assert.equal(count(),0);
});
test('mutating calls reject a stale expected context while duplicate receipts remain idempotent',async t=>{
 const {b,count}=fixture(t);let reads=0;b.msg.setMsgRead=async()=>{reads++;return{result:0};};
 await assert.rejects(b.call('messages.read',{account:'123',peer,epoch:'old'},{}),/context changed/);assert.equal(reads,0);
 const rejected=await b.call('messages.send',{account:'123',peer,epoch:'old',request_id:'stale-context',text:'no'},{});assert.equal(rejected.state,'failed');assert.equal(count(),0);
 const p={account:'123',epoch:b.epoch,peer,request_id:'known',text:'test'};
 const receipt=await b.send(p,nativePeer(peer));b.epoch='new-context';
 assert.equal((await b.send(p,nativePeer(peer))).native_id,receipt.native_id);assert.equal(count(),1);
});
test('business replies are rejected if the account context changes before the response',async t=>{
 const {b}=fixture(t);const replies=[];const socket={destroyed:false,writableLength:0,write:line=>replies.push(JSON.parse(line))};
 b.call=async()=>{b.epoch='new-context';return{messages:[]};};
 await b.handle(socket,JSON.stringify({jsonrpc:'2.0',id:1,method:'messages.history',params:{account:'123',peer}}));
 assert.ok(replies[0].error);assert.match(replies[0].error.message,/Account changed/);
});
test('account changes cancel old recent requests without deleting the next account request',async t=>{
 const {b}=fixture(t);b.recent={fetchAndSubscribeABatchOfRecentContact:()=>{}};
 b.session.getMsgService=()=>b.msg;b.session.getRecentContactService=()=>b.recent;b.subscribe=()=>{b.active=true;};
 const old=b.ensureView(1);const cancelled=assert.rejects(old,/context changed/);
 b.ready({selfUin:'456',selfUid:'u_b'});const current=b.ensureView(1);
 await cancelled;assert.equal(b.viewRequests.size,1);
 b.applyRecentViews([{listType:1,firstContactPos:'0',sortedContactList:[],changedList:[],moreDataAtTheBottom:false}]);
 await current;assert.equal(b.viewRequests.size,0);assert.equal(b.viewCancels.size,0);
});

test('faces retain native text/emoji order and normalize slash or bracket fallback names', t => {
  const {dir} = fixture(t);
  fs.writeFileSync(path.join(dir,'14.png'),'asset');
  for (const name of ['/大冤种','[大冤种]','[/大冤种]']) {
    const m=message({msgId:'1',chatType:1,peerUid:'u_self',elements:[
      {elementId:'a',textElement:{content:'before'}},
      {elementId:'b',faceElement:{faceIndex:14,faceText:name}},
      {elementId:'c',textElement:{content:'after'}},
    ]},'123',new QqResources({emojiDir:dir}));
    assert.equal(m.text,'before[大冤种]after');
    assert.deepEqual(m.parts,[{type:'text',text:'before'},{type:'attachment',element_id:'b'},{type:'text',text:'after'}]);
    const fallback=message({elements:[{faceElement:{faceIndex:99,faceText:'[认可]'}}]},'123',new QqResources({emojiDir:dir}));
    assert.equal(fallback.text,'[认可]');assert.deepEqual(fallback.parts,[{type:'text',text:'[认可]'}]);
  }
});
test('merged records preserve XML cards and only expand validated native parent chains', async t => {
  const {b}=fixture(t);
  const root={msgId:'10',chatType:1,peerUid:'u_self',elements:[{elementId:'a',elementType:16,multiForwardMsgElement:{xmlContent:'<msg><item><title>聊天记录</title><title>A &amp; B</title></item><summary>查看2条消息</summary></msg>'}}]};
  const nested={...root,msgId:'11'};
  const child={msgId:'12',chatType:0,peerUid:'forwarded-sender',elements:[{textElement:{content:'older forwarded body'}}]};
  const card=message(root,'123');assert.equal(card.text,'[合并转发聊天记录]');assert.ok(card.forward.includes('A &amp; B'));
  let calls=[];
  b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[root]});
  b.msg.getMultiMsg=async(_p,root,id)=>{calls.push([root,id]);return{result:0,msgList:id==='10'?[nested,child]:[child]};};
  const expanded=await b.call('messages.forward',{account:'123',peer,path:['10','11']},{});
  assert.deepEqual(calls,[['10','10'],['10','11']]);
  assert.equal(expanded.messages[0].text,'older forwarded body');assert.deepEqual(expanded.messages[0].peer,peer);
  await assert.rejects(b.call('messages.forward',{account:'123',peer,path:['10','999']},{}),/unavailable/);
  await assert.rejects(b.call('messages.forward',{account:'123',peer,path:Array(9).fill('10')},{}),/1..8/);
  const recalled=message({...root,elements:[...root.elements,{grayTipElement:{subElementType:1}}]},'123');
  assert.equal(recalled.forward,null);assert.deepEqual(recalled.parts,[]);
});

test('faces also resolve QQ downloaded animated and static resources', t => {
  const {dir}=fixture(t);
  fs.mkdirSync(path.join(dir,'apng'));fs.mkdirSync(path.join(dir,'static'));
  fs.writeFileSync(path.join(dir,'apng','s400.png'),'animated face');
  fs.writeFileSync(path.join(dir,'static','s401.png'),'static face');
  for (const id of [400,401]) {
    const m=message({elements:[{elementId:'1',faceElement:{faceIndex:id,faceText:'[认可]'}}]},'123',new QqResources({emojiResources:[dir]}));
    assert.equal(m.text,'[认可]');assert.equal(m.attachments.length,1);
    assert.equal(m.parts[0].type,'attachment');
  }
});

test('market faces render as one image, use the pinned QQ CDN, and cache concurrent downloads', async t => {
  const {b,dir}=fixture(t),id='0123456789abcdef0123456789abcdef';
  const raw={msgId:'1',chatType:1,peerUid:'u_self',elements:[{elementId:'2',marketFaceElement:{emojiId:id,faceName:'[认可]'}}]};
  const m=message(raw,'123');assert.equal(m.text,'[认可]');assert.equal(m.attachments[0].kind,'sticker');
  assert.deepEqual(m.parts,[{type:'attachment',element_id:'2'}]);
  const originalFetch=global.fetch;t.after(()=>{global.fetch=originalFetch;});let calls=0;
  global.fetch=async(url)=>{calls++;assert.equal(url,`https://gxh.vip.qq.com/club/item/parcel/item/01/${id}/raw300.gif`);return new Response(Buffer.from('GIF89a-test'));};
  b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[raw]});
  const [a,c]=await Promise.all([b.call('media.resolve',{account:'123',peer,id:'1',element_id:'2'},{}),b.call('media.resolve',{account:'123',peer,id:'1',element_id:'2'},{})]);
  assert.equal(a.path,c.path);assert.equal(calls,1);assert.ok(a.path.startsWith(dir));
  const cached=message(raw,'123',b.resources);assert.equal(cached.attachments[0].path,a.path);
  await b.resources.marketFace(id);assert.equal(calls,1);
  await assert.rejects(b.resources.marketFace('../secret'),/Invalid/);
});

test('reaction aggregates and targeted gray notifications remain structured native facts', t => {
  const {b}=fixture(t);
  const resources=b.resources;resources.faces.set('76',{name:'赞'});
  const raw={msgId:'1',msgSeq:'9007199254740993',chatType:2,peerUid:'100',elements:[{textElement:{content:'body'}}],emojiLikesList:[{emojiId:'76',emojiType:'1',likesCnt:'9007199254740995',isClicked:'1'}]};
  const value=message(raw,'123',resources);
  assert.equal(value.reactions[0].count,'9007199254740995');assert.equal(value.reactions[0].clicked,true);assert.equal(value.reactions[0].label,'赞');
  const xml='<gtip><qq jp="123" nm="Alice"/><url msgseq="9007199254740993"/><face id="76"/></gtip>';
  const notice=message({...raw,elements:[{grayTipElement:{xmlElement:{templId:'10382',content:xml}}}]},'123',resources);
  assert.equal(notice.reaction_notice,xml);assert.equal(notice.text,'[表情回应]');assert.ok(!notice.text.includes('[系统消息]'));
  let events=[];b.clients.add({subscribed:true});b.event=(kind,value)=>events.push({kind,value});
  b.messages([{...raw,elements:undefined}]);
  assert.deepEqual(events.map(e=>e.kind),['reactions.updated']);
});
test('reactions use exact native sequence, explicit emoji type and desired state, with paginated members', async t => {
  const {b}=fixture(t);const group={chat_type:2,uid:'100'};
  b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[{msgId:'1',msgSeq:'9007199254740993',chatType:2,peerUid:'100',elements:[]}]});
  const calls=[];
  b.msg.setMsgEmojiLikes=async(...args)=>{calls.push(args);return {result:0};};
  b.msg.getMsgEmojiLikesList=async(...args)=>{calls.push(args);return {result:0,emojiLikesList:[{tinyId:'9007199254740999',nickName:'Alice'}],cookie:'next',isLastPage:false};};
  const params={account:'123',epoch:b.epoch,peer:group,id:'1',emoji_id:'76',emoji_type:'1',set:true};
  await b.call('reactions.set',params,{});assert.deepEqual(calls[0].slice(1),['9007199254740993','76','1',true]);
  const page=await b.call('reactions.members',{...params,cookie:'prior'},{});
  assert.equal(page.members[0].uid,'9007199254740999');assert.equal(page.cookie,'next');assert.deepEqual(calls[1].slice(1),['9007199254740993','76','1','prior',false,50]);
  await assert.rejects(b.call('reactions.set',{...params,peer},{}),/group/);
  await assert.rejects(b.call('reactions.set',{...params,epoch:'stale'},{}),/session changed|Session context changed/);
  await assert.rejects(b.call('reactions.set',{...params,emoji_type:'0'},{}),/Invalid reaction/);
});
test('sticker catalogs use native favorites and a stale account cannot populate the new account cache', async t => {
  const {b,dir}=fixture(t);const file=path.join(dir,'image.gif');fs.writeFileSync(file,'GIF89a');
  b.resources.faces.set('14',{id:'14',name:'微笑',native:{faceIndex:14,faceType:1}});
  b.msg.fetchFavEmojiList=async()=>({result:0,emojiInfoList:[{md5:'abc',emoId:1,emoPath:file,modifyWord:'favorite'}]});
  const catalog=await b.call('stickers.list',{account:'123'},{});assert.deepEqual(catalog.items.map(s=>s.kind),['sticker','face']);
  assert.equal((await b.call('stickers.resolve',{account:'123',id:'favorite:abc'},{})).path,file);
  let done;b.msg.fetchFavEmojiList=()=>new Promise(resolve=>{done=resolve;});
  const pending=b.call('stickers.list',{account:'123'},{});b.account='456';b.epoch='next';b.stickers.clear();done({result:0,emojiInfoList:[{md5:'old'}]});
  await assert.rejects(pending,/session changed/);assert.equal(b.stickers.size,0);
});
test('face and custom sticker sends share durable deduplication and use native element types', async t => {
  const {b,dir}=fixture(t);b.resources.faces.set('14',{native:{faceIndex:14,faceType:1,faceText:'/微笑'}});
  const sent=[];b.msg.sendMsg=async(_id,_peer,elements)=>{sent.push(elements);return {result:0};};
  const p={account:'123',peer,epoch:b.epoch,request_id:'face-send',text:'',attachments:[{kind:'face',element_id:'14'}]};
  await Promise.all([b.send(p,nativePeer(peer)),b.send(p,nativePeer(peer))]);assert.equal(sent.length,1);assert.equal(sent[0][0].elementType,6);
  const file=path.join(dir,'custom.gif');fs.writeFileSync(file,'GIF89a');
  b.msg.getRichMediaFilePathForGuild=()=>file;
  await b.send({...p,request_id:'sticker-send',attachments:[{kind:'sticker',path:file,width:1,height:1}]},nativePeer(peer));
  assert.equal(sent[1][0].picElement.picSubType,1);assert.equal(sent[1][0].picElement.original,true);
});

test('a session change during reaction preflight never calls a mutation on the next account', async t => {
  const {b}=fixture(t);let release,mutations=0;
  b.msg.getMsgsByMsgId=()=>new Promise(resolve=>{release=resolve;});
  b.msg.setMsgEmojiLikes=()=>{mutations++;return {result:0};};
  const pending=b.call('reactions.set',{account:'123',epoch:b.epoch,peer:{chat_type:2,uid:'100'},id:'1',emoji_id:'76',emoji_type:'1',set:true},{});
  b.account='456';b.epoch='changed';
  release({result:0,msgList:[{msgId:'1',msgSeq:'1',elements:[]}]});
  await assert.rejects(pending,/session changed/);assert.equal(mutations,0);
});
test('resource metadata errors are non-fatal and legacy asset caches remain readable', async t => {
  const {dir}=fixture(t);const emojiDir=path.join(dir,'base');fs.mkdirSync(emojiDir);fs.writeFileSync(path.join(emojiDir,'default_config.json'),'{truncated');
  const cache=path.join(dir,'new-cache');const legacy=path.join(dir,'market-faces');fs.mkdirSync(legacy);
  const id='0123456789abcdef0123456789abcdef';const file=path.join(legacy,`${id}.gif`);fs.writeFileSync(file,'GIF89a');
  const resources=new QqResources({emojiDir,stateDir:dir,cacheDir:cache});assert.equal(resources.errors.length,1);assert.equal(await resources.marketFace(id),file);
  fs.writeFileSync(path.join(emojiDir,'default_config.json'),JSON.stringify({normalPanelResult:{SysEmojiGroupList:[{SysEmojiList:[{emojiId:'14',describe:'/微笑'}]}]}}));
  resources.reload();assert.equal(resources.errors.length,0);assert.equal(resources.faces.get('14').name,'微笑');
});
test('reaction images fall back to the installed QQ emoji catalog', t => {
  const {dir} = fixture(t);
  const emojiDir = path.join(dir, 'resource', 'default-emojis');
  fs.mkdirSync(emojiDir, {recursive: true});
  fs.writeFileSync(path.join(emojiDir, 'default_config.json'), JSON.stringify({
    normalPanelResult: {SysEmojiGroupList: [{SysEmojiList: [{emojiId: 424, describe: '/续标识'}]}]},
  }));
  const icon = path.join(emojiDir, '424.png');
  fs.writeFileSync(icon, '');
  const resources = new QqResources({appDir: dir, userData: path.join(dir, 'profile'), qqVersion: 'test'});
  const raw = {elements: [], emojiLikesList: [{emojiId: 424, emojiType: 1, likesCnt: 2}]};
  assert.deepEqual(message(raw, '123', resources).reactions, [{
    emoji_id: '424', emoji_type: '1', count: '2', clicked: false, label: '续标识', path: icon,
  }]);
});
test('reaction-only native updates cannot turn an unconfirmed send into a failed receipt', t => {
  const {b}=fixture(t);b.clients.add({subscribed:true});b.event=()=>{};
  b.receipts.set('123:pending',{account:'123',peer:{chat_type:2,uid:'100'},native_id:'1',state:'submitted'});
  b.messages([{msgId:'1',chatType:2,peerUid:'100',emojiLikesList:[]}]);
  assert.equal(b.receipts.get('123:pending').state,'submitted');
});

test('mutations require an expected host epoch and reactions reject a different native peer', async t => {
  const {b}=fixture(t);let count=0;b.msg.setMsgRead=()=>{count++;};
  await assert.rejects(b.call('messages.read',{account:'123',peer},{}),/context changed/);assert.equal(count,0);
  const result=await b.call('messages.send',{account:'123',peer,request_id:'missing-epoch',text:'x'},{});
  assert.equal(result.state,'failed');
  b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[{msgId:'1',msgSeq:'1',chatType:2,peerUid:'other-group',elements:[]}]});
  b.msg.setMsgEmojiLikes=()=>{count++;};
  await assert.rejects(b.call('reactions.set',{account:'123',epoch:b.epoch,peer:{chat_type:2,uid:'100'},id:'1',emoji_id:'76',emoji_type:'1',set:true},{}),/unavailable/);
  assert.equal(count,0);
});
test('unroutable native deltas invalidate state without emitting malformed messages', t => {
  const {b}=fixture(t);b.clients.add({subscribed:true});const events=[];b.event=(kind)=>events.push(kind);
  b.messages([{msgId:'1',emojiLikesList:[]}]);assert.deepEqual(events,['messages.invalidated']);
});

test('native references reject overflow and malformed IDs before calling C++ services', async t => {
  const {b}=fixture(t);let lookups=0;b.msg.getMsgsByMsgId=()=>{lookups++;throw new Error('unexpected native call');};
  for (const id of ['18446744073709551616','-1','x','01']) {
    await assert.rejects(b.call('messages.get',{account:'123',peer,ids:[id]},{}),/IDs required/);
    await assert.rejects(b.call('media.resolve',{account:'123',peer,id,element_id:'1'},{}),/IDs required/);
  }
  assert.equal(lookups,0);
});
test('media downloads are single-flight, bounded, and canceled on session changes', async t => {
  const {b}=fixture(t);let downloads=0;
  b.msg.getMsgsByMsgId=async(_peer,ids)=>({result:0,msgList:[{msgId:ids[0],chatType:1,peerUid:'u_self',elements:[{elementId:'1',picElement:{sourcePath:''}}]}]});
  b.msg.downloadRichMedia=()=>{downloads++;};
  const first=b.resolve({id:'1',element_id:'1'},nativePeer(peer));
  const second=b.resolve({id:'1',element_id:'1'},nativePeer(peer));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(downloads,1);assert.equal(b.mediaWaiters.size,1);
  b.unsubscribe(true);
  await assert.rejects(first,/session changed/);await assert.rejects(second,/session changed/);assert.equal(b.mediaWaiters.size,0);
  b.msg.downloadRichMedia=()=>{throw new Error('native download rejected');};
  await assert.rejects(b.resolve({id:'2',element_id:'1'},nativePeer(peer)),/native download rejected/);assert.equal(b.mediaWaiters.size,0);
});

test('bundled QQ emoji metadata preserves animated sticker fields when shared resources are not installed', t => {
  const {dir}=fixture(t);fs.writeFileSync(path.join(dir,'default_config.json'),JSON.stringify({normalPanelResult:{SysEmojiGroupList:[{SysEmojiList:[{emojiId:'311',describe:'/打call',emojiType:1,aniStickerId:1,aniStickerPackId:1}]}]}}));
  const resources=new QqResources({emojiDir:dir});const face=resources.faces.get('311');
  assert.equal(face.native.faceType,3);assert.equal(face.native.stickerId,1);assert.equal(face.native.packId,1);assert.equal(face.native.stickerType,1);
});
test('reaction capability follows the native single-message lookup',async t=>{
  const {b}=fixture(t);const peer={chat_type:2,uid:'group'};
  const raw={msgId:'100',msgSeq:'12',chatType:2,peerUid:'group',elements:[{textElement:{content:'original'}}]};
  b.msg.setMsgEmojiLikes=async()=>({result:0});b.msg.getMsgEmojiLikesList=async()=>({result:0});
  assert(!b.status().capabilities.includes('reactions'));
  b.msg.getSingleMsg=async(p,seq)=>{assert.equal(p.peerUid,'group');assert.equal(seq,'12');return{result:0,msgList:[raw,{...raw,msgSeq:'13'}]};};
  assert(b.status().capabilities.includes('reactions'));
  assert.equal((await b.call('reactions.refresh',{account:'123',peer,seq:'12'},{})).messages[0].text,'original');
  b.msg.getSingleMsg=async()=>{b.account='changed';return{result:0,msgList:[raw]};};
  await assert.rejects(b.call('reactions.refresh',{account:'123',peer,seq:'12'},{}),/session changed/);
});

test('account instances reuse native data and reject duplicate account sessions before init', t=>{
  const {AccountSession}=require('../bridge/accounts.cjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qqtui-accounts-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,'original QQ');fs.mkdirSync(root);
  const db=path.join(root,'existing.db');fs.writeFileSync(db,'existing chat data');
  const make=account=>{const paths={userData:root};const session=new AccountSession({getPath:key=>paths[key],setPath:(key,value)=>{paths[key]=value;}},{account,profile:path.join(dir,'profiles',account),leaseDir:path.join(dir,'leases')});assert.equal(paths.appData,session.profile);return session;};
  const one=make('123'),two=make('456'),duplicate=make('123');
  const config=id=>({selfUin:id,desktopPathConfig:{account_path:path.join(dir,'temporary'),other:7},secret:'unchanged'});
  assert.notEqual(one.engine({global_path_config:{}}).global_path_config.desktopGlobalPath,two.login({}).commonPath);
  assert.notEqual(one.login({}).commonPath,path.join(root,'global'));
  const first=one.prepare(config('123'));
  assert.equal(first.desktopPathConfig.account_path,root);
  assert.equal(first.desktopPathConfig.other,7);assert.equal(first.secret,'unchanged');
  assert.equal(two.prepare(config('456')).desktopPathConfig.account_path,root);
  assert.doesNotThrow(()=>one.prepare(config('123')));
  assert.throws(()=>duplicate.prepare(config('123')),/另一个宿主/);
  assert.throws(()=>two.prepare(config('123')),/仅登录 456/);
  assert.equal(fs.readFileSync(db,'utf8'),'existing chat data');
  one.close();assert.doesNotThrow(()=>duplicate.prepare(config('123')));
  two.close();duplicate.close();
  assert.equal(fs.readdirSync(path.join(dir,'leases')).length,0);
});

test('account catalog returns only display fields from native remembered logins',async t=>{
  const {b}=fixture(t);
  b.wrapper={NodeIKernelLoginService:{get:()=>({getLoginList:async()=>({result:0,LocalLoginInfoList:[{uin:'456',nickName:'name',uid:'private_uid',password:'never exposed'}]})})}};
  assert.deepEqual(await b.call('accounts.list',{},{}),{items:[{account:'456',name:'name'}]});
});

test('forwarded media lookup follows its record path and preserves native download routing',async t=>{
  const {b,dir}=fixture(t);
  const file=path.join(dir,'forward.png');fs.writeFileSync(file,'test image');
  const root={msgId:'10',chatType:1,peerUid:'u_self',elements:[{multiForwardMsgElement:{xmlContent:'<msg/>'}}]};
  const child={msgId:'12',chatType:2,peerUid:'789',elements:[{elementId:'8',picElement:{fileName:'image.png',sourcePath:file}}]};
  b.msg.getMsgsByMsgId=async(_peer,ids)=>({result:0,msgList:ids[0]==='10'?[root]:[]});
  b.msg.getMultiMsg=async(_peer,rootId,id)=>{assert.equal(rootId,'10');assert.equal(id,'10');return {result:0,msgList:[child]};};
  const expanded=await b.call('messages.forward',{account:'123',peer,path:['10']},{});
  assert.deepEqual(expanded.messages[0].forward_path,['10']);
  assert.equal((await b.call('media.resolve',{account:'123',peer,id:'12',element_id:'8',forward_path:['10']},{})).path,file);
  await assert.rejects(b.call('media.resolve',{account:'123',peer,id:'12',element_id:'8'},{}),/unavailable/);
  await assert.rejects(b.call('media.resolve',{account:'123',peer,id:'12',element_id:'8',forward_path:['99']},{}),/unavailable/);
  fs.unlinkSync(file);
  b.msg.downloadRichMedia=args=>{assert.equal(args.msgId,'10');assert.equal(args.elementId,'8');assert.equal(args.chatType,1);assert.equal(args.peerUid,'u_self');assert.equal(args.filePath,file);fs.writeFileSync(file,'downloaded');b.mediaWaiters.get('10:8').finish(null,{filePath:file});};
  assert.equal((await b.call('media.resolve',{account:'123',peer,id:'12',element_id:'8',forward_path:['10']},{})).path,file);
  fs.unlinkSync(file);
  b.msg.getMultiMsg=async(_peer,rootId,id)=>{
    assert.equal(rootId,'10');
    return {result:0,msgList:id==='10'?[{msgId:'11',elements:[{multiForwardMsgElement:{xmlContent:'<msg/>'}}]}]:[child]};
  };
  assert.equal((await b.call('media.resolve',{account:'123',peer,id:'12',element_id:'8',forward_path:['10','11']},{})).path,file);
});

test('gray tips use structured notice semantics and reaction targets resolve by native sequence',async t=>{
  const {b}=fixture(t);
  const poke=message({msgId:'10',elements:[{grayTipElement:{subElementType:17,jsonGrayTipElement:{jsonStr:JSON.stringify({align:'center',items:[{txt:'甲'},{txt:' 拍了拍 '},{txt:'乙'}]})}}}]},'123');
  assert.equal(poke.system_notice,true);assert.equal(poke.text,'甲 拍了拍 乙');
  assert.equal(message({msgId:'11',elements:[{textElement:{content:'撤回了消息'}}]},'123').system_notice,false);
  b.msg.getSingleMsg=async(_peer,seq)=>({result:0,msgList:[{msgId:'99',msgSeq:seq,chatType:1,peerUid:'u_self',elements:[{textElement:{content:'original'}}]}]});
  const found=await b.call('messages.sequence',{account:'123',peer,seq:'987654'},{});
  assert.equal(found.messages[0].id,'99');assert.equal(found.messages[0].text,'original');
});

test('forwarded images retain QQ supplied URL authentication and share a bounded trusted download',async t=>{
  const {b,dir}=fixture(t);let fetches=0;
  const origin='https://gchat.qpic.cn/download?appid=1407&fileid=native-file&rkey=native-key';
  t.mock.method(globalThis,'fetch',async url=>{fetches++;assert.equal(String(url),origin);return new Response(Buffer.from('GIF89a'),{status:200});});
  const image={md5HexStr:'0123456789abcdef0123456789abcdef',originImageUrl:origin,sourcePath:path.join(dir,'not-cached.jpg'),fileName:'image.gif'};
  const root={msgId:'10',chatType:1,peerUid:'u_self',elements:[{multiForwardMsgElement:{xmlContent:'<msg/>'}}]};
  const child={msgId:'12',chatType:2,peerUid:'284840486',elements:[{elementId:'8',picElement:image}]};
  b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[root]});
  b.msg.getMultiMsg=async()=>({result:0,msgList:[child]});
  b.session.getRichMediaService=()=>{throw new Error('Do not replace a QQ supplied picture URL with a file download');};
  const params={account:'123',peer,id:'12',element_id:'8',forward_path:['10']};
  const [first,second]=await Promise.all([b.call('media.resolve',params,{}),b.call('media.resolve',params,{})]);
  assert.equal(first.path,second.path);assert.equal(fetches,1);assert.ok(fs.existsSync(first.path));
  assert.equal(message(child,'123',b.resources).attachments[0].path,first.path);
  await assert.rejects(b.resources.image({...image,md5HexStr:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',originImageUrl:'https://127.0.0.1/private'}),/Untrusted/);
  assert.equal(fetches,1);
});

test('a stale forwarded image URL falls back to native download and creates its QQ supplied parent',async t=>{
  const {b,dir}=fixture(t);let attempts=0;
  const file=path.join(dir,'native','images','picture.png');
  const root={msgId:'10',chatType:1,peerUid:'u_self',elements:[{multiForwardMsgElement:{xmlContent:'<msg/>'}}]};
  const child={msgId:'12',chatType:2,peerUid:'789',elements:[{elementId:'8',picElement:{fileName:'picture.png',sourcePath:file,md5HexStr:'0123456789abcdef0123456789abcdef',originImageUrl:'https://gchat.qpic.cn/expired'}}]};
  b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[root]});
  b.msg.getMultiMsg=async()=>({result:0,msgList:[child]});
  b.resources.image=async()=>{attempts++;throw new Error('HTTP 404');};
  b.msg.downloadRichMedia=args=>{
    assert.equal(args.msgId,'10');
    assert.equal(args.elementId,'8');
    fs.writeFileSync(file,'native picture');
    b.mediaWaiters.get('10:8').finish(null,{filePath:file});
    return {result:0};
  };
  const result=await b.call('media.resolve',{account:'123',peer,id:'12',element_id:'8',forward_path:['10']},{});
  assert.equal(result.path,file);assert.equal(attempts,1);
});

test('QQ legacy picture references use the upstream CDN grammar without resource-key services',async t=>{
  const {dir}=fixture(t);const resources=new QqResources({stateDir:dir});let fetches=0;
  const md5=require('node:crypto').createHash('md5').update('GIF89a').digest('hex');
  t.mock.method(globalThis,'fetch',async url=>{fetches++;assert.equal(String(url),`https://gchat.qpic.cn/gchatpic_new/0/0-0-${md5.toUpperCase()}/0`);return new Response(Buffer.from('GIF89a'),{status:200});});
  const file=await resources.image({md5HexStr:md5,originImageUrl:'/download?appid=1407&fileid=native-reference'});
  assert.ok(fs.existsSync(file));assert.equal(fetches,1);
});

test('mail reminder cards expose readable fields and an official mail link, without card tokens', () => {
  const mail={title:'Sender',subTitle:'Subject',content:'Summary',mailUrl:'https://wx.mail.qq.com/list/readtemplate?mailid=test'};
  const raw={chatType:103,peerUid:'u_mail',msgId:'11',elements:[{arkElement:{bytesData:JSON.stringify({view:'mail',meta:{mail},config:{token:'private-token'}})}}]};
  const m=message(raw,'123');
  assert.equal(m.text,'Sender\nSubject\nSummary\n'+mail.mailUrl);
  assert.equal(m.parts[0].text,m.text);
  assert.ok(!m.text.includes('private-token'));
  mail.mailUrl='https://attacker.invalid/mail';
  raw.elements[0].arkElement.bytesData=JSON.stringify({view:'mail',meta:{mail}});
  assert.ok(!message(raw,'123').text.includes('attacker'));
  raw.elements[0].arkElement.bytesData='{bad json';
  assert.equal(message(raw,'123').text,'[QQ 邮箱提醒]');
});
test('conversation read validates native contact identity and handles mailbox and group assistant',async t=>{
  const {b}=fixture(t);const reads=[];const clears=[];
  b.contacts.set('mail',{chatType:103,peerUid:'u_mail'});
  b.contacts.set('folder',{chatType:7,peerUid:''});
  b.contacts.set('child',{chatType:2,peerUid:'42',unreadCnt:'4'});
  b.contacts.set('empty',{chatType:2,peerUid:'43',unreadCnt:'0'});
  b.views.set(2,{sortedContactList:['child','empty']});
  b.snapshot=async()=>({});b.ensureView=async()=>{};b.completeView=async()=>{};
  b.recent={clearMsgUnreadCount:async p=>{clears.push(p);}};
  b.msg.setMsgRead=async p=>{reads.push(p);return{result:0}};
  const params={account:'123',epoch:b.epoch};
  await b.call('conversations.read',{...params,id:'mail',peer:{chat_type:103,uid:'u_mail'}},{});
  assert.deepEqual(clears,[]);
  assert.deepEqual(reads,[{chatType:103,peerUid:'u_mail',guildId:''}]);
  await b.call('messages.read',{...params,peer:{chat_type:103,uid:'u_mail'}},{});
  assert.deepEqual(reads[1],reads[0]);
  await b.call('conversations.read',{...params,id:'folder',peer:{chat_type:7,uid:''}},{});
  assert.deepEqual(reads[2],{chatType:2,peerUid:'42',guildId:''});
  assert.deepEqual(clears,['folder']);
  b.msg.setMsgRead=async()=>({result:5,errMsg:'native read failed'});
  await assert.rejects(b.call('messages.read',{...params,peer:{chat_type:103,uid:'u_mail'}},{}),/native read failed/);
  await assert.rejects(b.call('conversations.read',{...params,id:'mail',peer:{chat_type:103,uid:'u_mail'}},{}),/native read failed/);
  await assert.rejects(b.call('conversations.read',{...params,id:'mail',peer:{chat_type:103,uid:'wrong'}},{}),/Conversation changed/);
  await assert.rejects(b.call('conversations.read',{...params,epoch:'stale',id:'mail',peer:{chat_type:103,uid:'u_mail'}},{}),/context/);
  await assert.rejects(b.call('messages.send',{...params,peer:{chat_type:103,uid:'u_mail'}},{}),/read-only/);
});

test('expired original images fall back to a labelled cached thumbnail and preserve actionable errors',async t=>{
  const {b,dir}=fixture(t);const small=path.join(dir,'small.png'),large=path.join(dir,'large.png');
  fs.writeFileSync(small,'small');fs.writeFileSync(large,'larger-thumbnail');
  const pic={sourcePath:'',thumbPath:new Map([[1,small],[2,large]])};
  b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[{msgId:'1',chatType:1,peerUid:'u_self',elements:[{elementId:'2',picElement:pic}]}]});
  b.msg.downloadRichMedia=()=>{throw new Error('2006021: srv_err_code=[-5503042] File is Invalid')};
  b.resources.image=async()=>{throw new Error('HTTP 404')};
  const result=await b.resolve({id:'1',element_id:'2'},nativePeer(peer));
  assert.equal(result.path,large);assert.match(result.warning,/仅显示 QQ 缓存的缩略图/);assert.match(result.warning,/-5503042/);
  pic.thumbPath.clear();
  await assert.rejects(b.resolve({id:'1',element_id:'2'},nativePeer(peer)),/HTTP 404.*重试/);
});
test('native notification decisions preserve important mentions in quiet and assistant groups',t=>{
  const {b}=fixture(t);let callback;const events=[];
  b.clients.add({subscribed:true,destroyed:true});b.event=(kind,data)=>events.push({kind,...data});
  b.recent={addKernelRecentContactListener:object=>{callback=object;}};
  b.msg.addKernelMsgListener=()=>{};
  b.session.getGroupService=()=>({addKernelGroupListener:()=>{}});
  b.session.getProfileService=()=>({addKernelProfileListener:()=>{}});
  b.subscribe();
  callback.onMsgUnreadCountUpdate(new Map([[1,{listType:1,msgListUnreadCnt:'5'}]]));assert.equal(b.unreadCounts.get(1),'5');
  const contact={chatType:103,peerUid:'mail',senderUin:'100',msgId:'10',isOnlineMsg:true,notifiedType:2,unreadCnt:'1',peerName:'QQ邮箱提醒',abstractContent:[{content:'new mail'}]};
  const emit=c=>callback.onRecentContactNotification([c],{msgListUnreadCnt:'8'},0);
  const alerts=()=>events.filter(e=>e.kind==='notification');
  emit({...contact,isOnlineMsg:false});assert.equal(alerts().length,0);
  emit(contact);assert.equal(alerts().length,1);assert.match(alerts()[0].notification.items[0].title,/^\[8\] QQ · 123 · QQ邮箱提醒$/);
  assert.deepEqual(alerts()[0].notification.items[0].target,{account:'123',peer:{chat_type:contact.chatType,uid:contact.peerUid},id:String(contact.msgId)});
  emit(contact);emit({...contact,msgId:'11',senderUin:'123'});
  emit({...contact,msgId:'12',isMsgDisturb:true,notifiedType:1});
  assert.equal(alerts().length,1);
  b.views.set(2,{sortedContactList:['nested']});
  for(const shieldFlag of ['2','4']) {
    const group={...contact,chatType:2,peerUid:'quiet-'+shieldFlag,contactId:'nested',shieldFlag,isMsgDisturb:true,unreadCnt:'0'};
    emit({...group,msgId:'20',notifiedType:1});
    const before=alerts().length;
    emit({...group,msgId:'21',atType:1,notifiedType:2});
    assert.equal(alerts().length,before+1,'native important @ must survive group mute, assistant membership and zero unread count');
  }
  assert.equal(alerts().length,3);
  const enabled={...contact,chatType:2,peerUid:'enabled',msgId:'30',shieldFlag:'1'};
  emit(enabled);assert.equal(alerts().length,4);
  emit({...enabled,msgId:'31',shieldFlag:'4',notifiedType:1});
  assert.equal(alerts().length,4,'quiet ordinary messages only update counts');
  emit({...enabled,msgId:'32',shieldFlag:'4',atType:2,notifiedType:2});
  assert.equal(alerts().length,5,'native important @all uses the same native decision');
  emit({...enabled,msgId:'33',notifiedType:undefined});
  emit({...enabled,msgId:'34',notifiedType:99});
  assert.equal(alerts().length,5,'unknown native decisions do not create alerts');
});

test('upload preparation creates only the native target directory and reports a missing source before submission',async t=>{
  const {b,dir,count}=fixture(t);const source=path.join(dir,'clipboard.png');fs.writeFileSync(source,'image bytes');const destination=path.join(dir,'native','nested','image.png');
  b.msg.getRichMediaFilePathForGuild=()=>destination;
  const request={account:'123',epoch:b.epoch,peer,request_id:'directory-copy',attachments:[{kind:'image',path:source,width:2,height:2}]};
  await b.send(request,nativePeer(peer));assert.equal(fs.readFileSync(destination,'utf8'),'image bytes');assert.equal(count(),1);
  b.msg.getRichMediaFilePathForGuild=()=>{fs.unlinkSync(source);return destination;};
  const failed=await b.call('messages.send',{...request,request_id:'missing-source'},{});assert.equal(failed.state,'failed');assert.match(failed.error,/重新选择附件/);assert.equal(count(),1);
});

test('reaction sequence lookup excludes gray tips sharing the target sequence and other peers', async t => {
  const {b}=fixture(t);const group={chat_type:2,uid:'100'};
  const original={msgId:'2',msgSeq:'42',chatType:2,peerUid:'100',elements:[{textElement:{content:'original'}}]};
  const tip={...original,msgId:'1',elements:[{grayTipElement:{xmlElement:{templId:'10382',content:'<gtip><url msgseq="42"/></gtip>'}}}]};
  b.msg.getSingleMsg=async(p,seq)=>{assert.equal(seq,'42');return {result:0,msgList:[tip,{...original,msgId:'3',peerUid:'other'},original]};};
  const result=await b.call('reactions.refresh',{account:'123',peer:group,seq:'42'},{});
  assert.deepEqual(result.messages.map(m=>m.id),['2']);
});

test('native group names resolve reaction actors, poke participants and recall operators with shared bounded queries', async t => {
  const {b}=fixture(t);let queries=0;
  b.session.getGroupService=()=>({getAllMemberList:async(_id,force)=>{assert.equal(force,true);queries++;return {result:{infos:new Map([
    ['u_actor',{uin:'456',cardName:'群名片',nick:'昵称'}],['u_target',{uin:'789',nick:'朋友'}],
  ])}};}});
  const base={chatType:2,peerUid:'100',senderUid:'u_target',senderUin:'789'};
  const raws=[
    {...base,msgId:'1',elements:[{grayTipElement:{xmlElement:{templId:'10382',content:'<gtip><qq uin="u_actor" jp="456"/><url msgseq="42"/></gtip>'}}}]},
    {...base,msgId:'2',elements:[{grayTipElement:{jsonGrayTipElement:{recentAbstract:'456拍了拍789',jsonStr:JSON.stringify({items:[{type:'qq',uid:'u_actor',txt:'456'},{txt:'拍了拍'},{type:'qq',uid:'u_target',txt:'789'}]})}}}]},
    {...base,msgId:'3',elements:[{grayTipElement:{subElementType:1,revokeElement:{operatorUid:'u_actor',operatorNick:'456'}}}]},
  ];
  const [messages]=await Promise.all([b.normalizeMessages(raws),b.normalizeMessages(raws)]);
  assert.equal(queries,1);assert.equal(messages[0].notice_names.u_actor,'群名片');
  assert.equal(messages[1].text,'群名片拍了拍朋友');assert.equal(messages[2].text,'群名片撤回了一条消息');
  await b.normalizeMessages(raws);assert.equal(queries,1);
  b.presentation.member('100',new Map());await b.normalizeMessages(raws);assert.equal(queries,2);
  b.presentation.close();assert.equal(b.presentation.nameLists.size,0);
});

test('group recall delegates other senders to QQ and preserves native rejection', async t => {
  const {b}=fixture(t);const group={chat_type:2,uid:'100'};let calls=0;
  b.msg.recallMsg=async(p,ids)=>{assert.equal(p.peerUid,'100');assert.deepEqual(ids,['42']);calls++;return {result:0};};
  await b.call('messages.recall',{account:'123',epoch:b.epoch,peer:group,id:'42'},{});
  assert.equal(calls,1);
  b.msg.recallMsg=async()=>({result:42,errMsg:'native permission denied'});
  await assert.rejects(b.call('messages.recall',{account:'123',epoch:b.epoch,peer:group,id:'42'},{}),/native permission denied/);
});

test('reaction refresh cannot cross an account change during the native fetch', async t => {
  const {b}=fixture(t);let lookedUp=false;
  b.msg.getSingleMsg=async()=>{b.account='456';return {result:0};};
  b.msg.getMsgsBySeqList=async()=>{lookedUp=true;return {result:0,msgList:[]};};
  await assert.rejects(b.call('reactions.refresh',{account:'123',peer:{chat_type:2,uid:'100'},seq:'42'},{}),/session changed/);
  assert.equal(lookedUp,false);
});

test('missing original messages never resolve to a gray tip or a neighboring sequence',async t=>{
  const {b}=fixture(t);const peer={chat_type:2,uid:'100'};
  const original={msgId:'2',msgSeq:'42',chatType:2,peerUid:'100',elements:[{textElement:{content:'body'}}]};
  for (const rows of [[],[{...original,msgSeq:'41'},{...original,msgId:'1',elements:[{grayTipElement:{xmlElement:{templId:'10382'}}}]}]]) {
    b.msg.getSingleMsg=async()=>({result:0,msgList:rows});
    assert.deepEqual((await b.call('messages.sequence',{account:'123',peer,seq:'42'},{})).messages,[]);
  }
});

test('image uploads use GIF bytes and matching native media subtypes rather than the filename', async t => {
  const cases = [
    ['GIF89a', 'favorite.jpg', 'sticker', 2000, 1],
    ['GIF87a', 'favorite', 'sticker', 2000, 1],
    ['GIF89a', 'picture.gif', 'image', 2000, 0],
    ['\x89PNG\r\n', 'favorite.gif', 'sticker', 1000, 1],
    ['\xff\xd8\xff\xe0JF', 'picture.jpg', 'image', 1000, 0],
  ];
  for (const [header, name, kind, type, subtype] of cases) {
    const {b,dir}=fixture(t);const source=path.join(dir,name),target=path.join(dir,'upload',name);
    fs.writeFileSync(source,Buffer.from(header,'latin1'));
    b.msg.getRichMediaFilePathForGuild=args=>{
      assert.equal(args.elementType,2);assert.equal(args.elementSubType,subtype);
      return target;
    };
    b.msg.sendMsg=async(_id,_peer,elements)=>{
      const picture=elements[0].picElement;
      assert.equal(picture.picType,type);assert.equal(picture.picSubType,subtype);
      assert.equal(picture.sourcePath,target);assert.deepEqual(fs.readFileSync(target),fs.readFileSync(source));
      return {result:0};
    };
    const receipt=await b.send({account:'123',epoch:b.epoch,peer,request_id:'image-format',attachments:[{path:source,name,kind,width:2,height:2}]},nativePeer(peer));
    assert.equal(receipt.state,'submitted');
  }
});

test('viewer leases are connection scoped and status updates work without subscribers', async t => {
  const { b } = fixture(t);
  const calls = [];
  b.options.desktop = {
    setReady: ready => calls.push(['ready', ready]),
    viewer: (client, active) => calls.push([client, active]),
  };
  b.phase = 'login';
  b.event('status', {status:b.status()});
  const client = {};
  await b.call('host.viewer', {active:true}, client);
  await b.call('host.viewer', {active:false}, client);
  await assert.rejects(b.call('host.viewer', {active:'yes'}, client), /Viewer state required/);
  assert.deepEqual(calls, [['ready',false],[client,true],[client,false]]);
});

test('closing the viewer RPC connection releases its desktop lease', async t => {
  const {b}=fixture(t);
  const leases=new Set();
  let release;
  const released=new Promise(resolve=>{release=resolve;});
  b.options.desktop={
    viewer(client,active) {
      if(active) leases.add(client);
      else { leases.delete(client); release(); }
    },
  };
  b.listen();
  const {once}=require('node:events');
  await once(b.server,'listening');
  const socket=require('node:net').createConnection(b.socketPath);
  t.after(async()=>{socket.destroy();await new Promise(resolve=>b.server.close(resolve));});
  await once(socket,'connect');
  socket.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'host.viewer',params:{active:true}})+'\n');
  await once(socket,'data');
  assert.equal(leases.size,1);
  socket.end();
  await released;
  assert.equal(leases.size,0);
});

test('type-10 cards render readable fields and links without exposing JSON or executing app URLs', () => {
  const raw={msgId:'10',chatType:2,peerUid:'group',elements:[{elementType:1,textElement:{content:'前文'}},{elementType:10,arkElement:{bytesData:JSON.stringify({app:'com.tencent.miniapp_01',meta:{detail_1:{title:'视频分享',desc:'标题\u001b[31m',qqdocurl:'https://example.com/video',url:'javascript:alert(1)',preview:'https://example.com/private-preview',appid:'private-app-id'}}})}}]};
  const normalized=message(raw,'123');
  assert.deepEqual(normalized.card_parts,[1]);
  assert.equal(normalized.parts[1].type,'text');
  assert(normalized.text.includes('视频分享\n标题[31m\nhttps://example.com/video'));
  assert(!normalized.text.includes('javascript:') && !normalized.text.includes('private-preview') && !normalized.text.includes('private-app-id'));
  raw.elements=[{elementType:10,arkElement:{bytesData:'invalid'}}];
  assert.equal(message(raw,'123').text,'[卡片消息]');
});
test('JSON merged-forward cards use the native forward reader', async t => {
  const {b}=fixture(t);
  const card={app:'com.tencent.multimsg',meta:{detail:{news:[{text:'甲: 内容'}],summary:'查看1条消息'}}};
  const raw={msgId:'10',chatType:1,peerUid:'u_self',elements:[{elementType:10,arkElement:{bytesData:JSON.stringify(card)}}]};
  b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[raw]});
  b.msg.getMultiMsg=async(_peer,root,id)=>{assert.equal(root,'10');assert.equal(id,'10');return {result:0,msgList:[{msgId:'11',chatType:1,peerUid:'u_self',elements:[{textElement:{content:'原消息'}}]}]};};
  assert.equal(message(raw,'123').forward,JSON.stringify(card));
  assert.equal((await b.call('messages.forward',{account:'123',peer,path:['10']},{})).messages[0].text,'原消息');
});
test('native unread anchors use the full peer and preserve sequence and message ID namespaces', async t => {
  const {b}=fixture(t),group={chat_type:2,uid:'group'},seq='90071992547409931',id='18446744073709551613';
  b.msg.getFirstUnreadMsgSeq=async p=>{assert.deepEqual(p,nativePeer(group));return {result:0,seq};};
  b.msg.getSingleMsg=async(p,value)=>{assert.equal(value,seq);return {result:0,msgList:[{chatType:2,peerUid:'group',msgSeq:seq,msgId:id}]};};
  assert.deepEqual(await b.call('conversations.unread',{account:'123',peer:group},{}),{id});
  b.msg.getSingleMsg=async()=>({result:0,msgList:[]});
  b.msg.getMsgsBySeqAndCount=async(p,value,count,desc,reverse)=>{
    assert.equal(value,seq);assert.equal(count,1);assert.equal(desc,false);assert.equal(reverse,false);
    return {result:0,msgList:[{chatType:2,peerUid:'group',msgSeq:'90071992547409932',msgId:id}]};
  };
  assert.deepEqual(await b.call('conversations.unread',{account:'123',peer:group},{}),{id});
  b.msg.getFirstUnreadMsgSeq=async()=>({result:0,seq:'0'});
  assert.deepEqual(await b.call('conversations.unread',{account:'123',peer:group},{}),{id:null});
  b.msg.getFirstUnreadMsgSeq=async()=>({result:5,errMsg:'unavailable'});
  await assert.rejects(b.call('conversations.unread',{account:'123',peer:group},{}),/unavailable/);
});
test('native message relay validates context and forwards the original message', async t => {
  const {b}=fixture(t); const calls=[];
  b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[{msgId:'42',chatType:1,peerUid:'u_self'}]});
  b.msg.forwardMsg=async(...args)=>{calls.push(args);return{result:0};};
  const params={account:'123',epoch:b.epoch,peer,id:'42',target:{chat_type:2,uid:'1234'}};
  await b.call('messages.relay',params,{});
  assert.deepEqual(calls[0],[['42'],nativePeer(peer),[nativePeer(params.target)],new Map()]);
  await assert.rejects(b.call('messages.relay',{...params,epoch:'stale'},{}),/context changed/);
  await assert.rejects(b.call('messages.relay',{...params,id:'bad'},{}),/Message ID/);
  b.presentation.speech=async()=>({state:'forbidden',reason:'全员禁言'});
  await assert.rejects(b.call('messages.relay',params,{}),/全员禁言/);
  assert.equal(calls.length,1);
});

test('identity metadata preserves UINs, mentions, faces, pokes and recall operators without altering parts', () => {
  const raw = {
    msgId: '100',
    msgSeq: '42',
    msgTime: '1700000001',
    chatType: 2,
    peerUid: '987654',
    peerUin: '987654',
    senderUid: 'u_sender',
    senderUin: '456789',
    sendNickName: '昵称',
    sendMemberName: '群名片',
    elements: [
      { textElement: { content: '@全体成员 ', atType: 1, atUid: 'all', atNtUid: 'all' } },
      { textElement: { content: '@Bob', atType: 2, atUid: '777', atNtUid: 'u_bob' } },
      { textElement: { content: '@High', atType: 2, atUid: '-1294967296', atNtUid: 'u_high' } },
      { textElement: { content: '@Me', atType: 4, atUid: '0', atNtUid: 'u_me' } },
      { textElement: { content: '@Role', atType: 8, atUid: '999', atNtUid: 'u_role' } },
      { textElement: { content: ' hello ' } },
      { faceElement: { faceIndex: 99, faceText: '[认可]' } },
      { faceElement: { faceIndex: 1, faceType: 5, pokeType: 1, faceText: '[戳一戳]' } },
      { faceElement: { faceIndex: 358, faceType: 3, resultId: '6', faceText: '[骰子]' } },
      { faceElement: { faceIndex: 359, faceType: 3, resultId: '2', faceText: '[猜拳]' } },
      { grayTipElement: { subElementType: 17, jsonGrayTipElement: { busiId: '1061', jsonStr: JSON.stringify({ items: [{ type: 'qq', uid: 'u_sender', uin: '456789', txt: '甲' }, { txt: '拍了拍' }, { type: 'qq', uid: 'u_bob', uin: '777', txt: '乙' }] }) } } },
    ],
  };
  const m = message(raw, '123');
  assert.equal(m.sender_uin, '456789');
  assert.equal(m.peer_uin, '987654');
  assert.equal(m.sender_nick, '昵称');
  assert.equal(m.sender_card, '群名片');
  assert.deepEqual(m.parts, [
    { type: 'text', text: '@全体成员 ' },
    { type: 'text', text: '@Bob' },
    { type: 'text', text: '@High' },
    { type: 'text', text: '@Me' },
    { type: 'text', text: '@Role' },
    { type: 'text', text: ' hello ' },
    { type: 'text', text: '[认可]' },
    { type: 'text', text: '[戳一戳]' },
    { type: 'text', text: '[骰子]' },
    { type: 'text', text: '[猜拳]' },
    { type: 'text', text: '甲拍了拍乙' },
  ]);
  assert.deepEqual(m.mentions, [
    { part: 0, all: true, uid: '', uin: '' },
    { part: 1, all: false, uid: 'u_bob', uin: '777' },
    { part: 2, all: false, uid: 'u_high', uin: '3000000000' },
    { part: 3, all: false, uid: 'u_me', uin: '123' },
  ]);
  assert.deepEqual(m.faces, [{ part: 6, id: '99' }]);
  assert.deepEqual(m.poke, { actor_uid: 'u_sender', actor_uin: '456789', target_uid: 'u_bob', target_uin: '777' });

  const recalled = message({
    ...raw,
    elements: [...raw.elements, { grayTipElement: { subElementType: 1, revokeElement: { operatorUid: 'u_admin' } } }],
  }, '123');
  assert.equal(recalled.recalled, true);
  assert.equal(recalled.revoke_operator_uid, 'u_admin');
  assert.deepEqual(recalled.mentions, []);
  assert.deepEqual(recalled.faces, []);
  assert.equal(recalled.poke, null);
});

test('group-wide @all segments validate group context and reject mixed member mentions', async t => {
  const { b } = fixture(t);
  const group = { chat_type: 2, uid: '1234' };
  let sent = null;
  b.msg.sendMsg = async (_id, _peer, elements) => {
    sent = elements;
    return { result: 0 };
  };
  await b.send({
    account: '123',
    epoch: b.epoch,
    peer: group,
    request_id: 'at-all-default',
    segments: [{ text: '', all: true }, { text: ' 开会了' }],
  }, nativePeer(group));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].textElement, {
    content: '@全体成员',
    atType: 1,
    atUid: 'all',
    atNtUid: 'all',
    atTinyId: '',
  });
  await b.send({
    account: '123',
    epoch: b.epoch,
    peer: group,
    request_id: 'at-all-omitted-text',
    segments: [{ all: true }, { text: ' 通知' }],
  }, nativePeer(group));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].textElement, {
    content: '@全体成员',
    atType: 1,
    atUid: 'all',
    atNtUid: 'all',
    atTinyId: '',
  });
  await assert.rejects(
    b.send({ account: '123', epoch: b.epoch, peer: group, request_id: 'at-all-false-no-text', segments: [{ all: false }] }, nativePeer(group)),
    /Invalid text segment/,
  );
  await assert.rejects(
    b.send({ account: '123', epoch: b.epoch, peer, request_id: 'at-all-private', segments: [{ text: '@全体成员', all: true }] }, nativePeer(peer)),
    /group conversation/,
  );
  await assert.rejects(
    b.send({ account: '123', epoch: b.epoch, peer: group, request_id: 'at-all-mixed', segments: [{ text: '@x', all: true, uid: 'u_1', uin: '1' }] }, nativePeer(group)),
    /Cannot combine/,
  );
});

test('profiles.resolve maps UINs and UIDs across native fallback services and respects session context', async t => {
  const { b } = fixture(t);
  b.selfUid = 'u_self';
  b.contacts.set('c1', { chatType: 1, peerUid: 'u_contact', peerUin: '888' });
  b.contacts.set('g1', { chatType: 2, peerUid: '777', peerUin: '777' });
  b.contacts.set('m1', { chatType: 103, peerUid: 'u_mail', peerUin: '10000' });
  b.session.getUixConvertService = () => ({
    getUid: async (uins) => ({ uidInfo: new Map(uins.filter((u) => u === '456').map((u) => [u, 'u_456'])) }),
    getUin: async (uids) => ({ uinInfo: new Map(uids.filter((u) => u === 'u_456').map((u) => [u, '456'])) }),
  });
  b.session.getProfileService = () => ({
    getUidByUin: async () => new Map([['789', 'u_masked*']]),
    getCoreAndBaseInfo: async (_store, uids) => new Map(uids.filter((u) => u === 'u_core').map((u) => [u, { coreInfo: { uin: '999' } }])),
  });
  b.session.getGroupService = () => ({
    getUidByUins: async () => ({ uids: new Map([['789', 'u_789']]) }),
  });
  assert(b.status().capabilities.includes('identity_metadata'));
  assert(b.status().capabilities.includes('profiles_resolve'));
  assert.equal(b.status().self_uid, 'u_self');
  const resolved = await b.call('profiles.resolve', {
    account: '123',
    uins: ['123', '456', '789', '888', '777', '10000'],
    uids: ['u_self', 'u_456', 'u_core', 'u_contact', '777', 'u_mail'],
  }, {});
  assert.deepEqual(resolved, {
    uin_to_uid: { '123': 'u_self', '456': 'u_456', '789': 'u_789', '888': 'u_contact' },
    uid_to_uin: { u_self: '123', u_456: '456', u_core: '999', u_contact: '888' },
  });
  let getterCalls = 0;
  b.session.getUixConvertService = () => { getterCalls += 1; throw new Error('uix unavailable'); };
  b.session.getProfileService = () => {
    getterCalls += 1;
    return {
      getUidByUin: async (_scope, uins) => new Map(uins.filter((u) => u === '456').map((u) => [u, 'u_456'])),
      getCoreAndBaseInfo: async (_store, uids) => new Map(uids.filter((u) => u === 'u_core').map((u) => [u, { coreInfo: { uin: '999' } }])),
    };
  };
  b.session.getGroupService = () => { getterCalls += 1; throw new Error('group unavailable'); };
  assert.deepEqual(
    await b.call('profiles.resolve', { account: '123', uins: ['123'], uids: ['u_self'] }, {}),
    { uin_to_uid: { '123': 'u_self' }, uid_to_uin: { u_self: '123' } },
  );
  assert.equal(getterCalls, 0);
  assert.deepEqual(
    await b.call('profiles.resolve', { account: '123', uins: ['123', '456'], uids: ['u_core'] }, {}),
    { uin_to_uid: { '123': 'u_self', '456': 'u_456' }, uid_to_uin: { u_core: '999' } },
  );
  await assert.rejects(b.call('profiles.resolve', { account: '123' }, {}), /1\.\.100/);
  await assert.rejects(b.call('profiles.resolve', { account: '123', uins: ['01'] }, {}), /1\.\.100/);
  b.session.getUixConvertService = () => ({
    getUid: async () => { b.epoch = 'rotated'; return { uidInfo: new Map() }; },
  });
  await assert.rejects(b.call('profiles.resolve', { account: '123', uins: ['456'] }, {}), /changed/);
});

test('merged and batch message relay preserve order, validate source IDs, and reject read-only targets', async t => {
  const { b } = fixture(t);
  b.selfUid = 'u_self';
  const mergedCalls = [];
  const forwardCalls = [];
  let lookupCalls = 0;
  const fixtureMsgs = {
    '10': { msgId: '10', chatType: 1, peerUid: 'u_self', sendNickName: 'BotNick' },
    '11': { msgId: '11', chatType: 1, peerUid: 'u_self', sendNickName: 'BotNick' },
    '12': { msgId: '12', chatType: 1, peerUid: 'u_self', senderUid: 'u_other', senderUin: '0' },
    '13': { msgId: '13', chatType: 1, peerUid: 'u_self' },
    '14': { msgId: '14', chatType: 1, peerUid: 'u_self', senderUid: 'u_self' },
  };
  b.msg.getMsgsByMsgId = async (_peer, ids) => {
    lookupCalls += 1;
    return {
      result: 0,
      msgList: ids.map((id) => fixtureMsgs[id]).filter(Boolean),
    };
  };
  b.msg.forwardMsg = async (...args) => { forwardCalls.push(args); return { result: 0 }; };
  b.msg.multiForwardMsgWithComment = async (...args) => { mergedCalls.push(args); return { result: 0 }; };
  assert(b.status().capabilities.includes('multi_relay'));
  const target = { chat_type: 2, uid: '1234' };
  await b.call('messages.relay', {
    account: '123',
    epoch: b.epoch,
    peer,
    ids: ['11', '10'],
    merge: false,
    target,
  }, {});
  assert.deepEqual(forwardCalls[0], [['11', '10'], nativePeer(peer), [nativePeer(target)], new Map()]);
  await b.call('messages.relay', {
    account: '123',
    epoch: b.epoch,
    peer,
    ids: ['10', '11', '12', '13', '14'],
    merge: true,
    names: ['AstrBot', '', '', '', ''],
    target,
  }, {});
  assert.deepEqual(mergedCalls[0][0], [
    { msgId: '10', senderShowName: 'AstrBot' },
    { msgId: '11', senderShowName: 'BotNick' },
    { msgId: '12', senderShowName: 'u_other' },
    { msgId: '13', senderShowName: '未知用户' },
    { msgId: '14', senderShowName: '123' },
  ]);
  assert.deepEqual(mergedCalls[0][1], nativePeer(peer));
  assert.deepEqual(mergedCalls[0][2], nativePeer(target));
  await assert.rejects(
    b.call('messages.relay', { account: '123', epoch: b.epoch, peer, ids: ['10', '11'], merge: false, names: ['A', 'B'], target }, {}),
    /Invalid relay sender names/,
  );
  await assert.rejects(
    b.call('messages.relay', { account: '123', epoch: b.epoch, peer, ids: ['10', '99'], merge: true, target }, {}),
    /unavailable/,
  );
  const lookupsBefore = lookupCalls;
  const mailbox = { chat_type: 103, uid: 'u_mail' };
  await assert.rejects(
    b.call('messages.relay', { account: '123', epoch: b.epoch, peer, ids: ['10', '11'], merge: false, target: mailbox }, {}),
    /read-only/,
  );
  await assert.rejects(
    b.call('messages.relay', { account: '123', epoch: b.epoch, peer, ids: ['10', '11'], merge: true, target: mailbox }, {}),
    /read-only/,
  );
  assert.equal(lookupCalls, lookupsBefore);
  assert.equal(forwardCalls.length, 1);
  assert.equal(mergedCalls.length, 1);
});

test('members.list and contacts.list expose extended member and contact metadata', async t => {
  const { b } = fixture(t);
  b.session.getBuddyService = () => ({ getBuddyListV2: async () => ({ result: 0, data: [{ buddyUids: ['u_f1'] }] }) });
  b.session.getProfileService = () => ({ getCoreAndBaseInfo: async () => new Map([['u_f1', { coreInfo: { uin: '555', nick: 'Alice', remark: '好友备注' } }]]) });
  b.session.getGroupService = () => ({
    getGroupList: (force) => {
      assert.equal(force, false);
      setImmediate(() => { for (const done of b.groupWaiters) done([{ groupCode: '777', groupName: '测试群', remarkName: '群备注', memberCount: 12, maxMember: 500 }]); b.groupWaiters.clear(); });
      return { result: 0 };
    },
    getAllMemberList: async () => ({
      result: {
        infos: new Map([
          ['u_m1', { uin: '666', nick: 'MemberNick', cardName: 'Card', role: 3, memberSpecialTitle: '头衔', joinTime: 100, lastSpeakTime: 200, shutUpTime: 0 }],
          ['u_m2', { uin: '667', nick: 'OwnerNick', cardName: '', role: 4 }],
          ['u_m3', { uin: '668', nick: 'RegularNick', cardName: '', role: 2 }],
          ['u_m4', { uin: '669', nick: 'StrangerNick', cardName: '', role: 1 }],
          ['u_m5', { uin: '670', nick: 'UnspecNick', cardName: '', role: 0 }],
        ]),
      },
    }),
  });
  const contacts = await b.call('contacts.list', { account: '123' }, {});
  assert.equal(contacts.items[0].uin, '555');
  assert.equal(contacts.items[0].nick, 'Alice');
  assert.equal(contacts.items[1].member_count, '12');
  const members = await b.call('members.list', { account: '123', peer: { chat_type: 2, uid: '777' } }, {});
  assert.equal(members.items[0].role, 'admin');
  assert.equal(members.items[0].card, 'Card');
  assert.equal(members.items[0].title, '头衔');
  assert.equal(members.items[1].role, 'owner');
  assert.equal(members.items[2].role, 'member');
  assert.equal(members.items[3].role, 'unknown');
  assert.equal(members.items[4].role, 'unknown');
});

test('onMsgRecall attaches msg_seq without overwriting integer event.seq', async t => {
  const { b } = fixture(t);
  let msgListener;
  const frames = [];
  b.clients.add({ subscribed: true, destroyed: false, writableLength: 0, write: (line) => frames.push(JSON.parse(line)) });
  b.msg.addKernelMsgListener = (obj) => { msgListener = obj; };
  b.recent = { addKernelRecentContactListener: () => {} };
  b.session.getGroupService = () => ({ addKernelGroupListener: () => {} });
  b.session.getProfileService = () => ({ addKernelProfileListener: () => {} });
  b.subscribe();
  msgListener.onMsgRecall(2, '998877', '42328');
  const invalidated = frames.find((f) => f.params.kind === 'messages.invalidated');
  assert.equal(typeof invalidated.params.seq, 'number');
  assert.equal(invalidated.params.msg_seq, '42328');
  assert.deepEqual(invalidated.params.peer, { chat_type: 2, uid: '998877' });
  const withUrl = message({
    msgId: '9', chatType: 2, peerUid: '998877',
    elements: [
      { elementId: '1', picElement: { fileName: 'a.gif', originImageUrl: '/download?appid=1407&fileid=abc&rkey=signed123', md5HexStr: '0123456789abcdef0123456789abcdef' } },
      { elementId: '2', picElement: { fileName: 'b.gif', originImageUrl: '/download?appid=1407&fileid=unsigned', md5HexStr: '0123456789abcdef0123456789abcdef' } },
      { elementId: '3', picElement: { fileName: 'c.jpg', originImageUrl: 'https://127.0.0.1/evil', md5HexStr: 'fedcba9876543210fedcba9876543210' } },
      { elementId: '4', picElement: { fileName: 'd.jpg', md5HexStr: '0123456789abcdef0123456789abcdef' } },
      { elementId: '5', marketFaceElement: { emojiId: '0123456789abcdef0123456789abcdef', faceName: '[开心]' } },
    ],
  }, '123');
  assert.equal(withUrl.attachments[0].url, 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc&rkey=signed123');
  assert.equal(withUrl.attachments[1].url, undefined);
  assert.equal(withUrl.attachments[2].url, undefined);
  assert.equal(withUrl.attachments[3].url, 'https://gchat.qpic.cn/gchatpic_new/0/0-0-0123456789ABCDEF0123456789ABCDEF/0');
  assert.equal(withUrl.attachments[4].url, 'https://gxh.vip.qq.com/club/item/parcel/item/01/0123456789abcdef0123456789abcdef/raw300.gif');
});
test('contacts list follows native recent snapshot order before inactive contacts', async t => {
  const {b}=fixture(t);
  b.session.getBuddyService=()=>({getBuddyListV2:async()=>({result:0,data:[{buddyUids:['u_a','u_b']}]})});
  b.session.getProfileService=()=>({getCoreAndBaseInfo:async()=>new Map([
    ['u_a',{coreInfo:{nick:'Alice'}}],
    ['u_b',{coreInfo:{nick:'Bob'}}],
  ])});
  b.session.getGroupService=()=>({getGroupList:async()=>{
    for (const done of b.groupWaiters) done([{groupCode:'100',groupName:'Group A'},{groupCode:'200',groupName:'Group B'}]);
    b.groupWaiters.clear();
    return {result:0};
  }});
  b.recent={getRecentContactListSnapShot:async()=>({info:{
    sortedContactList:['c_g2','c_u2'],
    changedList:[
      {contactId:'c_u2',chatType:1,peerUid:'u_b'},
      {contactId:'c_g2',chatType:2,peerUid:'200'},
    ],
  }})};
  const {items}=await b.call('contacts.list',{account:'123'},{});
  assert.deepEqual(items.map(c=>c.id),['2:200','1:u_b','1:u_a','2:100']);
});
test('reply lookup matches the requested message ID instead of taking msgList[0]', async t => {
  const {b}=fixture(t); const sent=[];
  b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[
    {msgId:'10',msgSeq:'1',chatType:1,peerUid:'u_self',senderUin:'1',senderUid:'u1',msgTime:'1',clientSeq:'1'},
    {msgId:'20',msgSeq:'2',chatType:1,peerUid:'u_self',senderUin:'2',senderUid:'u2',msgTime:'2',clientSeq:'2'},
  ]});
  b.msg.sendMsg=async(_id,_peer,elements)=>{sent.push(elements);return {result:0};};
  await b.send({epoch:b.epoch,peer,request_id:'reply-match',text:'ok',reply_to:'20'},nativePeer(peer));
  assert.equal(sent[0][0].replyElement.replayMsgId,'20');
  assert.equal(sent[0][0].replyElement.replayMsgSeq,'2');
  b.msg.getMsgsByMsgId=async()=>({result:0,msgList:[
    {msgId:'10',msgSeq:'1',chatType:1,peerUid:'u_self',senderUin:'1',senderUid:'u1',msgTime:'1',clientSeq:'1'},
  ]});
  await assert.rejects(
    b.send({epoch:b.epoch,peer,request_id:'reply-missing',text:'ok',reply_to:'20'},nativePeer(peer)),
    /Reply message unavailable/,
  );
});
test('BaseEmojiService syncs metadata, resolves native paths, and downloads missing faces on demand', async t => {
  const {b, dir} = fixture(t);
  const events = [];
  b.event = (name) => events.push(name);
  const baseDir = path.join(dir, 'base-emoji');
  const icon526 = path.join(baseDir, '526', 'apng', '526.png');
  fs.mkdirSync(path.dirname(icon526), {recursive: true});
  fs.writeFileSync(icon526, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const downloaded = [];
  b.baseEmoji = {
    fetchFullSysEmojis: async () => ({
      normalPanelResult: {
        SysEmojiGroupList: [{
          groupName: '默认',
          SysEmojiList: [
            {emojiId: '526', describe: '/欢迎', qzoneCode: '10526', emojiType: 1},
            {emojiId: '520', describe: '/测试表情', qzoneCode: '10520', emojiType: 1},
          ],
        }],
      },
    }),
    getBaseEmojiPathByIds: (reqs) => {
      const map = new Map();
      for (const req of reqs) {
        if (req.emojiId === '526') map.set('526', {apngDirPath: path.dirname(icon526)});
      }
      return map;
    },
    downloadBaseEmojiById: async (req) => {
      downloaded.push(req);
      if (req.emojiId === '520') {
        const target = path.join(baseDir, '520', 'png', '520.png');
        fs.mkdirSync(path.dirname(target), {recursive: true});
        fs.writeFileSync(target, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        return {result: 0, emojiPathInfo: {pngDirPath: path.dirname(target)}};
      }
      return {result: -1, errMsg: 'not found'};
    },
  };
  await b.syncBaseEmojis();
  assert.equal(b.resources.reactionLabel('526', '1'), '欢迎');
  assert.equal(b.resources.facePath('526'), icon526);
  assert.equal(b.resources.reactionLabel('520', '1'), '测试表情');
  assert.ok(events.includes('stickers.invalidated'));
  events.length = 0;

  const raw = {
    msgId: '1', chatType: 2, peerUid: '100',
    elements: [{elementId: 'e1', faceElement: {faceIndex: 520, faceType: 2, faceText: ''}}],
    emojiLikesList: [
      {emojiId: '520', emojiType: '1', likesCnt: '2'},
      {emojiId: '521', emojiType: '1', likesCnt: '1'},
    ],
  };
  const before = await b.normalizeMessages([raw]);
  assert.equal(before[0].reactions[0].label, '测试表情');
  assert.equal(before[0].reactions[0].path, '');
  assert.equal(before[0].parts[0].text, '[测试表情]');

  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(downloaded.map((d) => d.emojiId).sort(), ['520', '521']);
  assert.equal(downloaded.find((d) => d.emojiId === '520').emojiInfo.qzoneCode, '10520');
  assert.ok(events.includes('messages.invalidated'));

  const after = await b.normalizeMessages([raw]);
  assert.ok(after[0].reactions[0].path.endsWith(path.join('520', 'png', '520.png')));
  assert.equal(after[0].attachments[0].kind, 'emoji');
  assert.ok(after[0].attachments[0].path.endsWith(path.join('520', 'png', '520.png')));
  // Failed ID 521 stays in cooldown and is not re-requested immediately.
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(downloaded.filter((d) => d.emojiId === '521').length, 1);
});

test('video downloads use manual trigger parameters and ignore thumbnail completions', async t => {
  const { b, dir } = fixture(t);
  const peer = { chat_type: 2, uid: '100' };
  const thumb = path.join(dir, 'Thumb', 'clip_0.png');
  const video = path.join(dir, 'Ori', 'clip.mp4');
  fs.mkdirSync(path.dirname(thumb), { recursive: true });
  fs.writeFileSync(thumb, 'thumb');
  let listener;
  b.recent = { addKernelRecentContactListener: () => 1 };
  b.session = {
    ...b.session,
    getGroupService: () => ({ addKernelGroupListener: () => 1 }),
    getProfileService: () => ({ addKernelProfileListener: () => 1 }),
  };
  b.msg.addKernelMsgListener = (l) => { listener = l; return 1; };
  b.msg.getMsgsByMsgId = async () => ({
    result: 0,
    msgList: [{
      msgId: '77',
      chatType: 2,
      peerUid: '100',
      elements: [{ elementId: '88', videoElement: { fileName: 'clip.mp4', fileSize: '2048', filePath: video } }],
    }],
  });
  let captured;
  b.msg.downloadRichMedia = (args) => {
    captured = args;
    setImmediate(() => {
      listener.onRichMediaDownloadComplete({
        msgId: '77', msgElementId: '88', fileDownType: 2, thumbSize: 0, filePath: thumb, fileErrCode: 0,
      });
      fs.writeFileSync(video, 'mp4-bytes');
      listener.onRichMediaDownloadComplete({
        msgId: '77', msgElementId: '88', fileDownType: 1, thumbSize: 0, filePath: video, fileErrCode: 0,
      });
    });
  };
  b.subscribe();
  const res = await b.call('media.resolve', { account: '123', peer, id: '77', element_id: '88' }, {});
  assert.equal(captured.downloadType, 1);
  assert.equal(captured.downSourceType, 1);
  assert.equal(captured.triggerType, 0);
  assert.equal(captured.thumbSize, 0);
  assert.equal(res.path, video);
});

test('attachment dimensions clamp negative and non-finite native sizes to zero', () => {
  const m = message({
    msgId: '1',
    chatType: 2,
    peerUid: '100',
    elements: [
      { elementId: 'e1', picElement: { fileName: 'neg.png', picWidth: -1, picHeight: -1 } },
      { elementId: 'e2', picElement: { fileName: 'nan.png', picWidth: 'bad', picHeight: 320.9 } },
    ],
  }, '123');
  assert.deepEqual(
    m.attachments.map((a) => [a.width, a.height]),
    [[0, 0], [0, 320]],
  );
});
