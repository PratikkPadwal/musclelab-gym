import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import * as firestore from 'firebase/firestore';
import { JSDOM } from 'jsdom';

const { collection, doc, setDoc, updateDoc, getDoc, getDocs, deleteDoc, writeBatch } = firestore;
const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const moduleCode = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
// Use the actual page and handlers, excluding every CDN import and Firebase initializer.
const script = moduleCode.slice(moduleCode.indexOf('const IDLE_TIMEOUT_MS'));
assert.ok(script.startsWith('const IDLE_TIMEOUT_MS') && !script.includes('initializeApp('));
const rules = readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8');
const as = uid => env.authenticatedContext(uid).firestore();
const read = (db, path) => getDoc(doc(db, path));
const profile = (uid, role, active = true) => ({ uid, role, active, name:uid, email:uid + '@example.test' });
let env;
before(async () => {
  firestore.setLogLevel('silent');
  env = await initializeTestEnvironment({
    projectId: 'demo-musclelab', firestore: { host: '127.0.0.1', port: 8080, rules }
  });
});
after(async () => env?.cleanup());
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    const batch = writeBatch(db);
    const data = {
      'users/owner': {uid:'owner', name:'Owner', role:'admin'},
      'users/lead': profile('lead','manager'),
      'users/front': profile('front','receptionist'),
      'users/coach': profile('coach','trainer'),
      'users/other': profile('other','trainer'),
      'users/inactive': profile('inactive','admin',false),
      'users/malformed': profile('malformed','owner'),
      'users/mismatch': profile('owner','admin'),
      'users/noFlag': {role:'receptionist'},
      'staff/payroll': {name:'Private staff',salary:9999},
      'expenses/e1': {description:'Private expense',amount:1234},
      'plans/month': {name:'Month',price:1000,days:30},
      'settings/gym': {name:'Test Gym',phone:'1111111111'},
      'personalTraining/pt1': {memberName:'Sam', trainerName:'Coach', sessions:8,
        date:'2027-01-03', amount:4000, note:'Private note'}
    };
    for (const [path, fields] of Object.entries(data)) batch.set(doc(db, path),fields);
    await batch.commit();
  });
});

async function eventually(fn) {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await wait(40);
  }
  assert.ok(fn(), 'Expected the observed state to update');
}

async function openApp(t, uid, overrides = {}) {
  const dom = new JSDOM(html, {url:'https://example.test'});
  const { window } = dom;
  const db = as(uid);
  const auth = {currentUser:{uid}};
  let observer;
  const reads = [];
  const deps = {
    ...firestore, db, auth, authAux:{}, window, document:window.document, Option:window.Option,
    localStorage:window.localStorage,
    setTimeout:window.setTimeout.bind(window), clearTimeout:window.clearTimeout.bind(window),
    onAuthStateChanged: (_, cb) => { observer = cb; },
    signOut: async target => {
      if (target === auth) { auth.currentUser = null; await observer(null); }
    },
    ...overrides
  };
  for (const name of ['getDocsFromServer','getDocFromServer','onSnapshot']) {
    const original = deps[name];
    deps[name] = (ref, ...rest) => {
      reads.push(ref.path);
      return original(ref, ...rest);
    };
  }
  const app = Function(...Object.keys(deps), "'use strict';\n" + script +
    '\nreturn { clearSession, state:()=>S, access:canVisit };')(...Object.values(deps));
  t.after(() => { app.clearSession(); window.close(); });
  await observer(auth.currentUser);
  const el = id => window.document.getElementById(id);
  return { ...app, window, el, reads, db, auth,
    visible: () => el('appContainer').style.display === 'flex',
    pages: () => [...window.document.querySelectorAll('.nav-item[data-page]:not([hidden])')].map(n => n.dataset.page)
  };
}

test('no public signup, unauthenticated reads, writes or access with invalid profiles', async () => {
  const anon = env.unauthenticatedContext().firestore();
  for (const db of [anon, as('missing'), as('inactive'), as('malformed'), as('mismatch'), as('noFlag')]) {
    await assertFails(getDocs(collection(db,'users')));
    await assertFails(getDocs(collection(db,'members')));
    await assertFails(setDoc(doc(db,'users/newUser'), profile('newUser','admin')));
    await assertFails(setDoc(doc(db,'enquiries/a'), {name:'Test'}));
  }
});

test('missing, revoked, malformed and unreadable profiles stop before gym data', async t => {
  for (const uid of ['missing','inactive','malformed','mismatch','noFlag','offline']) {
    const app = await openApp(t, uid, uid === 'offline'
      ? {getDocFromServer: async () => { throw new Error('Unavailable'); }} : {});
    assert.equal(app.auth.currentUser, null);
    assert.deepEqual(app.reads, ['users/' + uid]);
    assert.equal(app.visible(), false);
    assert.equal(app.window.setupAdmin, undefined);
    assert.equal(app.window.showApp, undefined);
  }
});

test('only active admins can manage other accounts, including legacy owner', async () => {
  const owner = as('owner');
  await assertSucceeds(getDocs(collection(owner,'users')));
  await assertSucceeds(setDoc(doc(owner,'users/new'), profile('new','trainer')));
  await assertSucceeds(updateDoc(doc(owner,'users/new'), {role:'receptionist'}));
  await assertSucceeds(updateDoc(doc(owner,'users/new'), {active:false}));
  await assertFails(updateDoc(doc(owner,'users/owner'), {active:false}));
  await assertFails(updateDoc(doc(owner,'users/owner'), {role:'trainer'}));
  await assertFails(updateDoc(doc(owner,'users/new'), {role:'invalid'}));
  await assertFails(deleteDoc(doc(owner,'users/new')));
  for (const uid of ['coach','front','lead']) {
    const db = as(uid);
    await assertFails(updateDoc(doc(db,'users/'+uid), {role:'admin'}));
    await assertFails(updateDoc(doc(db,'users/owner'), {active:false}));
    await assertFails(getDocs(collection(db,'users')));
  }
});

test('duplicate email cannot restore or promote a login, and self-edit handlers do nothing', async t => {
  let attempts = 0;
  const app = await openApp(t,'owner',{
    createUserWithEmailAndPassword:async () => { attempts++; throw {code:'auth/email-already-in-use'}; }
  });
  assert.equal(app.visible(),true);
  const {window:w,el,db} = app;
  el('newUserName').value='Unintended change';
  el('newUserEmail').value='inactive@example.test';
  el('newUserPass').value='fixture';
  el('newUserRole').value='trainer';
  await w.createAppUser();
  assert.equal(attempts,1);
  assert.equal(el('newUserPass').value,'');
  assert.deepEqual((await read(db,'users/inactive')).data(),profile('inactive','admin',false));
  await w.editUserRole('owner','trainer');
  w.deleteAppUser('owner');
  assert.equal(el('confirmModal').classList.contains('active'),false);
  assert.equal((await read(db,'users/owner')).data().role,'admin');
});

test('trainer cannot read gym records, fees, other assignments or open desk actions', async t => {
  const app = await openApp(t,'coach');
  assert.equal(app.visible(),true);
  assert.deepEqual(app.pages(),['dashboard']);
  assert.deepEqual([...new Set(app.reads)],['users/coach','users/coach/sessions']);
  const {el,window:w,db} = app;
  for (const c of ['staff','members','plans','expenses','personalTraining','payments','receivables','enquiries','users/other/sessions']) {
    await assertFails(getDocs(collection(db,c)));
  }
  await assertFails(read(db,'settings/gym'));
  await assertFails(setDoc(doc(db,'users/coach/sessions/a'), {memberName:'Sam'}));
  w.navigate('payments');
  w.openMemberModal();
  w.openPTModal();
  w.openInvoiceModal('sample');
  w.openExpenseModal();
  assert.equal(el('headerTitle').textContent,'Dashboard');
  assert.equal(w.document.querySelector('.modal-overlay.active'),null);
  assert.equal(el('statsGrid').hidden,true);
  assert.equal(el('dashboardPage').textContent.includes('Private'),false);
  assert.equal(w.openModal,undefined);
  assert.equal(app.access('unknown'), false);
});

test('admin assignment, reassignment and PT deletion update the linked trainer only', async t => {
  const owner = await openApp(t,'owner');
  const coach = await openApp(t,'coach');
  const other = await openApp(t,'other');
  const {window:w,el,db} = owner;
  const assign = async uid => {
    await w.openAssignment('pt1');
    assert.equal(el('assignmentModal').classList.contains('active'),true,el('toastContainer').textContent);
    el('trainerAccount').value=uid;
    assert.equal(el('trainerAccount').value,uid);
    await w.saveAssignment();
    assert.equal(el('assignmentModal').classList.contains('active'),false,el('toastContainer').textContent);
    assert.equal((await read(db,'personalTraining/pt1')).data().trainerUid,uid);
  };
  await assign('coach');
  await eventually(()=>coach.el('trainerSessions').textContent.includes('Sam'));
  const record = await read(coach.db,'users/coach/sessions/pt1');
  assert.deepEqual(record.data(),{memberName:'Sam',sessions:8,date:'2027-01-03'});
  assert.equal(other.state().trainerSessions.length,0);
  await assertFails(updateDoc(doc(db,'users/coach/sessions/pt1'),{phone:'555'}));
  await assertFails(updateDoc(doc(db,'users/coach/sessions/pt1'),{amount:4000}));
  await assertFails(deleteDoc(doc(db,'personalTraining/pt1')));
  await assign('other');
  await eventually(()=>coach.state().trainerSessions.length===0 && other.state().trainerSessions.length===1);
  assert.equal(coach.el('trainerSessions').textContent.includes('Sam'),false);
  await assign('');
  await eventually(()=>other.state().trainerSessions.length===0);
  await assign('coach');
  w.deletePT('pt1');
  el('confirmOk').click();
  await eventually(()=>owner.state().personalTraining.length===0);
  assert.equal((await read(db,'users/coach/sessions/pt1')).exists(),false);
});

test('reception gets desk access, no administrative screens, salaries, exports, assignments or deletion',async t=>{
  const app=await openApp(t,'front');
  const {window:w,el,db}=app;
  assert.equal(app.visible(),true);
  assert.deepEqual(app.pages(),['dashboard','members','plans','payments','dues','personaltraining','enquiries']);
  for (const page of ['staff','settings','expenses','analytics','reports']) {
    assert.equal(app.access(page),false);
    w.navigate(page);
    assert.equal(el('headerTitle').textContent,'Dashboard');
  }
  for (const c of ['staff','expenses','users']) {
    assert.equal(app.reads.includes(c),false);
    await assertFails(getDocs(collection(db,c)));
  }
  for (const path of ['staff/x','plans/x','expenses/x','settings/gym','users/coach/sessions/pt1']) {
    await assertFails(setDoc(doc(db,path), {name:'Test'}));
  }
  await assertFails(updateDoc(doc(db,'personalTraining/pt1'),{trainerUid:'coach'}));
  for (const fn of ['deleteMember','togglePlan','savePlan','deleteEnquiry','deletePT',
    'createAppUser','editUserRole','exportReport','exportCSV','openAssignment']) await w[fn]('pt1');
  assert.equal(w.document.querySelector('.modal-overlay.active'),null);
  assert.equal(el('payDue').readOnly,true);
  assert.equal(el('mPayDue').readOnly,true);
  await assertSucceeds(setDoc(doc(db,'enquiries/q'),{name:'Test'}));
  await assertSucceeds(updateDoc(doc(db,'enquiries/q'),{status:'Interested'}));
  for(const path of ['enquiries/q','personalTraining/pt1','members/m','payments/p','receivables/r']) {
    await assertFails(deleteDoc(doc(db,path)));
  }
  w.openPTModal();
  el('ptMemberName').value='Asha';
  el('ptTrainerName').value='Coach';
  el('ptAmount').value='2500';
  el('ptSessions').value='5';
  await w.savePT();
  assert.equal((await getDocs(collection(db,'personalTraining'))).size,2);
});

test('the app can register, renew, edit contacts and collect dues at reception under real rules',async t=>{
  const {window:w,el,db}=await openApp(t,'front');
  const register=async amount=>{
    w.openMemberModal();
    el('mName').value='Test Client';
    el('mPhone').value=String(9000000000+amount);
    el('mPlan').value='month';
    el('mJoinDate').value='2027-01-01';
    w.onMemberPlanChange();
    el('mPayAmt').value=String(amount);
    w.updateMemberDue();
    await w.saveMember();
    assert.equal(el('memberModal').classList.contains('active'),false,el('toastContainer').textContent);
  };
  for (const amount of [600,0,1000]) await register(amount);
  const member=(await read(db,'members/ML001')).data();
  const due='receivables/'+member.membershipDueId;
  assert.equal((await read(db,due)).data().amount,400);
  await assertFails(updateDoc(doc(db,due),{amount:0,status:'collected'}));
  await assertFails(updateDoc(doc(db,'members/ML001'),{expiryDate:'2030-01-01'}));
  await assertFails(updateDoc(doc(db,'payments/'+member.membershipPaymentId),{amount:1}));
  w.openMemberModal('ML001');
  el('mPhone').value='2222222222';
  await w.saveMember();
  assert.equal((await read(db,'members/ML001')).data().phone,'2222222222');
  for (const amount of [100,300]) {
    w.openCollectModal(member.membershipDueId);
    el('collectAmt').value=String(amount);el('collectDate').value='2027-01-03';
    await w.saveCollect();
    assert.equal(el('collectModal').classList.contains('active'),false,el('toastContainer').textContent);
  }
  assert.equal((await read(db,due)).data().status,'collected');
  w.openRenewalModal('ML001');
  el('payDate').value='2027-02-01';
  el('payAmt').value='900';
  w.updatePayDue();
  await w.savePayment();
  assert.equal(el('paymentModal').classList.contains('active'),false,el('toastContainer').textContent);
  assert.equal((await getDocs(collection(db,'payments'))).size,5);
});

test('a discounted registration is rejected at the database for reception and allowed for admins',async()=>{
  const register=db=>{
    const batch=writeBatch(db);
    batch.set(doc(db,'memberPhones/9000000007'),{memberId:'ML007'});
    batch.set(doc(db,'members/ML007'),{phone:'9000000007',planId:'month',membershipPaymentId:'pay_RCP0007',
      membershipDueId:'',expiryDate:'2027-01-31'});
    batch.set(doc(db,'payments/pay_RCP0007'),{receiptNo:'RCP0007',planId:'month',planPrice:1000,
      memberId:'ML007',expiryDate:'2027-01-31',discountAmount:200,dueAtSale:0,amount:800,mode:'Cash'});
    return batch.commit();
  };
  await assertFails(register(as('front')));
  await assertFails(register(as('lead')));
  await assertSucceeds(register(as('owner')));
});

test('revocation and role changes clear active views, private data and pending dialogs',async t=>{
  const owner=as('owner');
  for(const [uid,change] of [['front',{active:false}],['coach',{role:'receptionist'}]]){
    const app=await openApp(t,uid);
    assert.equal(app.visible(),true);
    if(uid==='front') {
      app.window.openPTModal();
      app.el('ptMemberName').value='Private';
    }
    await updateDoc(doc(owner,'users/'+uid),change);
    await eventually(()=>!app.visible() && !app.auth.currentUser);
    assert.equal(app.state().personalTraining.length,0);
    assert.equal(app.el('ptMemberName').value,'');
    assert.equal(app.window.document.querySelector('.modal-overlay.active'),null);
    assert.equal(app.access('dashboard'),false);
  }
});

test('role changes preserve revoked status and legacy admin access without granting new access', async t => {
  const owner = await openApp(t,'owner');
  const { db, window:w } = owner;
  await w.editUserRole('inactive','trainer');
  assert.equal((await read(db,'users/inactive')).data().active,false);
  await w.editUserRole('noFlag','admin');
  assert.equal((await read(db,'users/noFlag')).data().active,false);
  await w.editUserRole('front','admin');
  const admin = await openApp(t,'front');
  await admin.window.editUserRole('owner','trainer');
  await eventually(()=>!owner.visible());
  const previous = (await read(admin.db,'users/owner')).data();
  assert.equal(previous.active,true);
  assert.equal(previous.role,'trainer');
});

test('sign-in does not invent dues from today’s prices for older receipts', async t => {
  const db = as('owner');
  await env.withSecurityRulesDisabled(ctx=>setDoc(doc(ctx.firestore(),'payments/legacy'), { planId:'month',memberId:'old',memberName:'Test',amount:750,receiptNo:'RCP0012' }));
  for (const uid of ['front','owner']) {
    const app = await openApp(t,uid);
    assert.equal(app.visible(),true);
    assert.equal((await getDocs(collection(db,'receivables'))).empty,true);
  }
});

test('cash totals and export controls stay admin-only, desk records are displayed as text', async t => {
  const db = as('owner');
  await setDoc(doc(db,'enquiries/lead'), {name:'A & B <test>',phone:'555',status:'New'});
  for (const uid of ['front','owner']) {
    const {window:w,el} = await openApp(t,uid);
    w.navigate('enquiries');
    assert.ok(el('enquiriesTable').textContent.includes('A & B <test>'));
    w.navigate('payments');
    w.navigate('personaltraining');
    for (const id of ['dailySummary','ptSummary']) {
      assert.equal(el(id).hidden,uid==='front');
      assert.equal(el(id).textContent.trim()==='',uid==='front');
    }
    assert.equal(w.document.querySelector('[onclick="exportCSV()"]').hidden,uid==='front');
  }
});

test('early renewal preview, receipts, profile and a second renewal agree on the new expiry',async t=>{
  const db=as('owner');
  await seedMember(db,{membershipPaymentId:'',membershipDueId:'',initialDiscount:1000,name:'Client',phone:'1111111111',joinDate:'2026-12-16',
    planId:'month',planName:'Month',expiryDate:'2027-01-15'});
  await setDoc(doc(db,'plans/short'),{name:'Short',price:300,days:7});
  const {window:w,el}=await openApp(t,'front');
  w.navigate('members');
  w.openRenewalModal('ML005');
  el('payDate').value='2026-12-25';
  w.updateRenewalPreview();
  assert.match(el('renewalPreview').textContent,/15\/01\/2027/);
  assert.match(el('renewalPreview').textContent,/14\/02\/2027/);
  el('payPlan').value='short';
  w.onPayPlanChange();
  assert.match(el('renewalPreview').textContent,/22\/01\/2027/);
  el('payPlan').value='month';
  w.onPayPlanChange();
  el('payAmt').value='700';
  w.updatePayDue();
  await w.savePayment();
  assert.match(el('membersTable').textContent,/14\/02\/2027/);
  const current=(await read(db,'members/ML005')).data();
  assert.equal(current.joinDate,'2026-12-16');
  assert.equal(current.expiryDate,'2027-02-14');
  const receipt=(await read(db,'payments/'+current.membershipPaymentId)).data();
  assert.equal(receipt.date,'2026-12-25');
  assert.equal(receipt.validFrom,'2027-01-16');
  assert.equal(receipt.expiryDate,current.expiryDate);
  const due=(await read(db,'receivables/'+current.membershipDueId)).data();
  assert.equal(due.createdAt,'2026-12-25');
  assert.equal(due.amount,300);
  w.openMemberModal('ML005');
  el('mPhone').value='2222222222';
  await w.saveMember();
  assert.equal((await read(db,'members/ML005')).data().expiryDate,current.expiryDate);

  w.openPaymentModal();
  assert.equal(el('renewalPreview').hidden,true);
  el('payMember').value='ML005';
  w.onPayMemberChange();
  el('payDate').value='2027-01-04';
  w.updateRenewalPreview();
  assert.match(el('renewalPreview').textContent,/16\/03\/2027/);
  await w.savePayment();
  assert.equal((await read(db,'members/ML005')).data().expiryDate,'2027-03-16');
  w.openInvoiceModal(current.membershipPaymentId);
  assert.match(el('invoiceContent').textContent,/25\/12\/2026/);
  assert.match(el('invoiceContent').textContent,/16\/01\/2027/);
  assert.match(el('invoiceContent').textContent,/14\/02\/2027/);
  assert.doesNotMatch(el('invoiceContent').textContent,/16\/03\/2027/);
});

test('two desks renewing from the same expiry create only one receipt and one extension',async t=>{
  const db=as('owner');
  await seedMember(db,{membershipPaymentId:'',membershipDueId:'',initialDiscount:1000,name:'Client',phone:'1111111111',joinDate:'2027-01-01',
    planId:'month',planName:'Month',expiryDate:'2027-01-31'});
  const desks=await Promise.all([openApp(t,'owner'),openApp(t,'front')]);
  for(const {window:w,el} of desks) {
    w.openRenewalModal('ML005');
    el('payDate').value='2027-01-20';
    w.updateRenewalPreview();
  }
  await Promise.all(desks.map(app=>app.window.savePayment()));
  assert.equal((await getDocs(collection(db,'payments'))).size,1);
  assert.equal((await read(db,'members/ML005')).data().expiryDate,'2027-03-02');
  assert.equal(desks.filter(app=>app.el('paymentModal').classList.contains('active')).length,1);
  assert.ok(desks.some(app=>app.el('toastContainer').textContent.includes('Membership changed')));
});

test('manager gets desk and expense entry but no expense revisions or admin tools',async t=>{
  const app=await openApp(t,'lead');
  const {window:w,el,db}=app;
  for(const page of ['members','payments','plans','dues','enquiries','personaltraining','expenses']) assert.equal(app.access(page),true,page);
  for(const page of ['reports','analytics','staff','settings']) assert.equal(app.access(page),false,page);
  assert.equal(el('payDue').readOnly,true);
  assert.equal(el('mPayDue').readOnly,true);
  w.navigate('expenses');
  assert.match(el('expTable').textContent,/Private expense/);
  w.openExpenseModal();
  el('expDescription').value='Cleaning';
  el('expAmount').value='150.50';
  await w.saveExpense();
  const saved=(await getDocs(collection(db,'expenses'))).docs.find(d=>d.data().description==='Cleaning');
  assert.ok(saved,el('toastContainer').textContent);
  assert.equal(saved.data().addedByUid,'lead');
  assert.equal(el('expTable').querySelector('[title="Delete"]'),null);
  await assertFails(updateDoc(saved.ref,{amount:3}));
  await assertFails(deleteDoc(saved.ref));
  await assertFails(setDoc(doc(db,'expenses/invalid'),{...saved.data(),amount:-1}));
  await assertFails(setDoc(doc(db,'expenses/spoof'),{...saved.data(),addedByUid:'owner'}));
  await assertFails(setDoc(doc(as('front'),'expenses/x'),{...saved.data(),addedByUid:'front',addedBy:'front'}));
  await assertFails(getDocs(collection(db,'staff')));
  await assertFails(deleteDoc(doc(db,'personalTraining/pt1')));
  await assertSucceeds(deleteDoc(doc(as('owner'),saved.ref.path)));
});

test('admin package lifecycle, duplicate prevention and inactive sale protection', async t=>{
  const {window:w,el,db}=await openApp(t,'owner');
  const add=async name=>{
    w.openPlanModal();
    el('pName').value=name;
    el('pDays').value='45';
    el('pPrice').value='1250.50';
    await w.savePlan();
  };
  await add('Flex Pass');
  await add(' FLEX   pass ');
  const plans=await getDocs(collection(db,'plans'));
  assert.equal(plans.size,2,el('toastContainer').textContent);
  const ref=plans.docs.find(p=>p.id!=='month').ref;
  for(const patch of [{days:0},{days:1.2},{price:0},{price:42.003}]) await assertFails(updateDoc(ref,patch));
  await assertFails(deleteDoc(ref));
  await w.togglePlan(ref.id);
  assert.equal((await getDoc(ref)).data().active,false);
  const desk=await openApp(t,'lead');
  desk.window.openMemberModal();
  desk.window.openPaymentModal();
  for(const id of ['mPlan','payPlan']) assert.ok(!desk.el(id).textContent.includes('Flex'));
  await assertFails(setDoc(doc(desk.db,'members/test'),{planId:ref.id,membershipPaymentId:'',membershipDueId:''}));
  await w.togglePlan(ref.id);
  assert.equal((await getDoc(ref)).data().active,true);
});

test('settings persist and custom receipts work for reception without changing old prices',async t=>{
  const owner=await openApp(t,'owner');
  owner.window.navigate('settings');
  for(const [key,value] of Object.entries({Prefix:'ml',Start:101,Reminder:14,Terms:'Keep this receipt.'}))
    owner.el('settings'+key).value=value;
  await owner.window.saveGymSettings();
  const gs=(await read(owner.db,'settings/gym')).data();
  assert.equal(gs.prefix,'ML',owner.el('toastContainer').textContent);
  assert.equal(gs.reminderDays,14);
  await assertFails(updateDoc(doc(owner.db,'settings/gym'),{prefix:'bad!'}));
  const {window:w,el,db}=await openApp(t,'front');
  w.openMemberModal();
  for(const [key,value] of Object.entries({Name:'Test',Phone:'1111111111',Plan:'month',JoinDate:'2027-01-01'}))
    el('m'+key).value=value;
  w.onMemberPlanChange();
  await w.saveMember();
  const path='payments/pay_ML0101';
  assert.ok((await read(db,path)).exists(),el('toastContainer').textContent);
  await updateDoc(doc(owner.db,'plans/month'),{price:1500,active:false});
  assert.equal((await read(db,path)).data().planPrice,1000);
  w.openInvoiceModal('pay_ML0101');
  assert.match(el('invoiceBody').textContent,/Keep this receipt/);
});

async function seedMember(db,data) {
  const batch=writeBatch(db);
  batch.set(doc(db,'memberPhones',data.phone),{memberId:'ML005'});
  batch.set(doc(db,'members/ML005'),data);
  await batch.commit();
}

test('two desks cannot claim the same mobile with different IDs, even with country code',async t=>{
  const a=await openApp(t,'front'), b=await openApp(t,'lead');
  for(const [app,id,phone] of [[a,'ML021','+91 98765-43210'],[b,'ML022','9876543210']]){
    app.window.openMemberModal();
    for(const [key,value] of Object.entries({Id:id,Name:'Existing',Phone:phone,Plan:'month',JoinDate:'2026-01-01'}))
      app.el('m'+key).value=value;
    app.window.onMemberPlanChange();
  }
  await Promise.all([a.window.saveMember(),b.window.saveMember()]);
  const members=await getDocs(collection(a.db,'members'));
  assert.equal(members.size,1,a.el('toastContainer').textContent);
  assert.equal((await getDocs(collection(a.db,'payments'))).size,1);
  const id=members.docs[0].id;
  assert.equal((await read(a.db,'memberPhones/9876543210')).data().memberId,id);
  await assertFails(deleteDoc(doc(a.db,'memberPhones/9876543210')));
  await assertFails(updateDoc(doc(a.db,'members',id),{phone:'9999999999'}));
  const admin=await openApp(t,'owner');
  const {window:w,el}=admin;
  w.navigate('members');
  el('memberSearch').value='+91 98765 43210';
  w.renderMembers();
  w.openMemberModal();
  el('mPhone').value='09876543210';
  w.checkMobile();
  el('mobileHint').querySelector('button').click();
  const renew=el('profileBody').querySelector('button[onclick*="openRenewalModal"]');
  assert.match(renew.textContent,/Renew expired/);
  w.openRenewalModal(id);
  el('payDate').value='2027-01-01';
  await w.savePayment();
  const renewed=(await read(a.db,'members/'+id)).data();
  assert.equal(renewed.expiryDate,'2027-01-31',el('toastContainer').textContent);
  assert.equal((await getDocs(collection(a.db,'payments'))).size,2);
  await assertFails(updateDoc(doc(admin.db,'members',id),{expiryDate:'2030-01-01'}));
});

test('discount, partial collection, stale desk, PT and expense reconcile in admin report and CSV',async t=>{
  let csv;
  const owner=await openApp(t,'owner',{Blob,URL:{createObjectURL:b=>{csv=b;return 'blob:test'},revokeObjectURL(){}}});
  const {window:w,el,db}=owner;
  w.openMemberModal();
  for(const [key,value] of Object.entries({Name:'Test',Phone:'9123456789',Plan:'month',JoinDate:'2027-04-01'}))
    el('m'+key).value=value;
  w.onMemberPlanChange();
  el('mPayAmt').value='500.25';
  w.updateMemberDue();
  assert.equal(el('mPayDue').value,'499.75');
  el('mPayDue').value='399.75';
  await w.saveMember();
  const member=(await read(db,'members/ML001')).data();
  const id=member.membershipDueId;
  const other=await openApp(t,'lead');
  for(const a of [owner,other]){
    a.window.openCollectModal(id);
    a.el('collectDate').value='2027-04-03';
    a.el('collectAmt').value='100.25';
  }
  await w.saveCollect();
  await other.window.saveCollect();
  assert.match(other.el('toastContainer').textContent,/Balance changed/);
  const due=(await read(db,'receivables/'+id)).data();
  assert.equal(due.amount,299.50);
  await assertFails(deleteDoc(doc(db,'payments',member.membershipPaymentId)));
  await assertFails(deleteDoc(doc(db,'receivables',id)));
  w.openInvoiceModal(member.membershipPaymentId);
  assert.match(el('invoiceBody').textContent,/399.75/);
  assert.match(el('invoiceBody').textContent,/900/);
  w.openInvoiceModal(due.lastCollectionId);
  assert.match(el('invoiceBody').textContent,/299.5/);
  w.openPTModal();
  for(const [key,value] of Object.entries({MemberName:'Test',TrainerName:'Coach',Amount:'300',Date:'2027-04-03',Mode:'UPI'}))
    el('pt'+key).value=value;
  await Promise.all([w.savePT(),w.savePT()]);
  w.openExpenseModal();
  el('expDescription').value='Rent';
  el('expAmount').value='200.10';
  el('expDate').value='2027-04-04';
  await Promise.all([w.saveExpense(),w.saveExpense()]);
  w.navigate('reports');
  el('rptMonth').value='2027-04';
  w.renderReport();
  assert.equal(el('rptTable').querySelectorAll('tbody tr').length,4,el('toastContainer').textContent);
  assert.match(el('rptSummary').textContent,/700.4/);
  w.HTMLAnchorElement.prototype.click=()=>{};
  w.exportReport();
  const text=await csv.text();
  for(const entry of ['Total collection,,,,,900.5','Net cash flow,,,,,700.4','Discounts,,,,,100','UPI,,,,,300','Dues collected,,,,,100.25','Expense,-200.1']) assert.ok(text.includes(entry),text);
});
