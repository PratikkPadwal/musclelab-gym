const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(process.argv[2] || require('node:path').join(__dirname, '../index.html'), 'utf8').replace(/\r\n/g, '\n');
const names = ['mobileDigits','reserveMobile','moneyPaise','saleAmounts','recordData','upsertLocal','readSalePlan','readAvailableReceipt','saleReceivable','saveMember','savePayment','saveCollect','nextReceiptNo','nextMemberId','getPlan','getMember','pad2','calendarDate','addDays','renewalPeriod','selectedPaymentPlan','fmtDate'];
const code = names.map(name => {
  const one = source.match(new RegExp('function ' + name + '\\([^\\n]*\\) \\{[^\\n]*\\}(?=\\n)'));
  if (one) return one[0];
  const match = source.match(new RegExp('(?:async )?function ' + name + '\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}'));
  if (!match) throw new Error('Missing ' + name);
  return match[0];
}).join('\n');
function setup({role='admin',existing=true,expiry='2027-01-31',days=30, fields={}, extra={}, fail=false, repeat=false}={}) {
  const plan = {id:'p1',name:'Monthly',price:1000,days};
  const member = {id:'ML001',name:'Existing',phone:'123',planId:'p1',expiryDate:expiry};
  const S = {collectQuote:{id:'rx1',amount:400,last:''},members: existing?[member]:[],plans:[plan],payments:[],receivables:[],editMemberId:null};
  const initial = {'plans/p1':{...plan}, ...(existing?{'members/ML001':{...member}}:{}), ...extra};
  const data = new Map(Object.entries(structuredClone(initial)));
  const values = {mId:'ML002',mName:'Test',mPhone:'9876543210',mJoinDate:'2027-01-01',mPlan:'p1',
    mPayAmt:'600',mPayDue:'400',mPayMode:'Cash',mEmail:'',mDob:'',mGender:'',mAddress:'',mEmergency:'',
    payMember:'ML001',payPlan:'p1',payAmt:'600',payDate:'2027-01-01',payDue:'400',payMode:'UPI',payNote:'',
    collectAmt:'300',collectMode:'Cash',collectDate:'2027-01-02',collectNote:'',...fields};
  const elements = {};
  const toasts=[], closed=[];
  let attempts=0, commits=0, ids=0, active=false;
  const context = vm.createContext({S,db:{},authGeneration:1,
    renewalSelection:{member:{id:member.id,expiryDate:expiry??'',membershipPaymentId:''},plans:[{...plan}]},
    sessionIsCurrent:g=>g===1,hasAccess:scope=>role==='admin'||(scope==='desk'&&role==='receptionist'),
    console:{log(){}},_financialWriteInProgress:false,_collectRxId:'rx1',
    document:{getElementById(id){return elements[id] ||= {value:values[id]||'',dataset:{},classList:{contains:()=>false}};}},
    doc(_db, coll,id){return coll+'/'+id;},
    async runTransaction(_db, callback){
      attempts++;
      const one = async () => {
        const writes=[]; let wrote=false;
        const result=await callback({
          async get(ref){assert.equal(wrote,false,'all transaction reads must precede writes');return {exists:()=>data.has(ref),data:()=>structuredClone(data.get(ref))};},
          set(ref,record){wrote=true;writes.push(['set',ref,structuredClone(record)]);},
          update(ref,record){wrote=true;writes.push(['update',ref,structuredClone(record)]);}
        });
        return {result,writes};
      };
      if(repeat) await one();
      const {result,writes}=await one();
      if(fail) throw new Error('simulated transaction failure');
      for(const [op,key,record] of writes){if(op==='update')assert.ok(data.has(key));data.set(key,op==='update'?{...data.get(key),...record}:record);}
      commits++;
      return result;
    },
    async fsUpdate(coll,id,record){data.set(coll+'/'+id,{...data.get(coll+'/'+id),...record});},
    async fsSet(coll,id,record){data.set(coll+'/'+id,record);},
    uid:(p)=>p+'_'+(++ids),todayStr:()=> '2027-01-01',fmtMoney:n=>'₹'+n,
    toast:(msg,type)=>toasts.push({msg,type}),showLoader:x=>{active=x;},closeModal:id=>closed.push(id),
    renderMembers(){},renderPage(){}
  });
  vm.runInContext(code,context);
  return {data,S,context,toasts,closed,values,call:name=>vm.runInContext(name+'()',context),attempts:()=>attempts,commits:()=>commits,active:()=>active};
}
const by=(x,prefix)=>[...x.data.entries()].filter(([k])=>k.startsWith(prefix+'/'));
const lastError=x=>x.toasts.at(-1)?.type;
const due={id:'rx1',memberId:'ML001',memberName:'Existing',description:'Balance',relatedPayId:'pay_old',amount:400,status:'pending'};
test('partial registration creates member, payment and due in a single transaction',async()=>{const x=setup();await x.call('saveMember');assert.equal(x.commits(),1);assert.equal(by(x,'members').length,2);assert.equal(by(x,'payments')[0][1].amount,600);assert.equal(by(x,'receivables')[0][1].amount,400);assert.equal(x.S.members.length,2);assert.equal(x.closed.length,1);});
test('zero-payment registration creates full due but no fictitious receipt',async()=>{const x=setup({fields:{mPayAmt:'0',mPayDue:'1000'}});await x.call('saveMember');assert.equal(by(x,'payments').length,0);assert.equal(by(x,'receivables')[0][1].amount,1000);assert.equal(x.commits(),1);});
test('failed registration leaves no partial writes or local phantom member and keeps form open',async()=>{const x=setup({fail:true});await x.call('saveMember');assert.equal(by(x,'members').length,1);assert.equal(by(x,'payments').length,0);assert.equal(by(x,'receivables').length,0);assert.equal(x.S.members.length,1);assert.equal(x.closed.length,0);assert.equal(lastError(x),'error');assert.equal(x.active(),false);});
test('duplicate member registration never overwrites existing record',async()=>{const x=setup({fields:{mId:'ML001'}});await x.call('saveMember');assert.equal(x.data.get('members/ML001').name,'Existing');assert.equal(by(x,'payments').length,0);assert.equal(lastError(x),'error');});
test('early renewal extends the existing membership and keeps the original payment and due dates',async()=>{
  const x=setup();
  await x.call('savePayment');
  assert.equal(x.commits(),1);
  const p=by(x,'payments')[0][1];
  assert.equal(x.data.get('members/ML001').expiryDate,'2027-03-02');
  assert.equal(x.S.members[0].expiryDate,'2027-03-02');
  assert.equal(p.expiryDate,'2027-03-02');
  assert.equal(p.previousExpiryDate,'2027-01-31');
  assert.equal(p.validFrom,'2027-02-01');
  assert.equal(p.date,'2027-01-01');
  assert.equal(p.amount,600);
  const rx=by(x,'receivables')[0][1];
  assert.equal(rx.amount,400);
  assert.equal(rx.createdAt,'2027-01-01');
});
test('renewal failure leaves all records and local state unchanged',async()=>{const x=setup({fail:true,fields:{payDate:'2027-02-01'}});await x.call('savePayment');assert.equal(by(x,'payments').length,0);assert.equal(x.S.payments.length,0);assert.equal(x.S.members[0].expiryDate,'2027-01-31');assert.equal(x.data.get('members/ML001').expiryDate,'2027-01-31');assert.equal(x.closed.length,0);});
test('registration and renewal reject overpayment, negative and malformed money',async()=>{for(const a of ['1001','-1','1.001','NaN']){const x=setup({fields:{mPayAmt:a,payAmt:a}});await x.call('saveMember');await x.call('savePayment');assert.equal(x.commits(),0);assert.equal(by(x,'payments').length,0);assert.equal(lastError(x),'error');}});
test('manual discount is retained and excessive dues are rejected',async()=>{const x=setup({fields:{payAmt:'600',payDue:'200'}});await x.call('savePayment');const p=by(x,'payments')[0][1];assert.equal(p.planPrice,1000);assert.equal(p.discountAmount,200);assert.equal(p.dueAtSale,200);const y=setup({fields:{payAmt:'600',payDue:'401'}});await y.call('savePayment');assert.equal(y.commits(),0);});
test('stale receipt sequence advances past existing receipt documents',async()=>{const x=setup({extra:{'payments/pay_RCP0001':{receiptNo:'RCP0001',amount:500}}});await x.call('savePayment');assert.equal(x.data.get('payments/pay_RCP0001').amount,500);assert.equal(x.data.get('payments/pay_RCP0002').receiptNo,'RCP0002');});
test('double-click and transaction retry produce one payment and one due',async()=>{const x=setup({repeat:true});await Promise.all([x.call('savePayment'),x.call('savePayment')]);assert.equal(x.attempts(),1);assert.equal(by(x,'payments').length,1);assert.equal(by(x,'receivables').length,1);assert.equal(x.S.payments.length,1);});
test('partial collection reads live balance and links receipt to receivable',async()=>{const x=setup({extra:{'receivables/rx1':due}});await x.call('saveCollect');assert.equal(x.data.get('receivables/rx1').amount,100);assert.equal(by(x,'payments')[0][1].relatedReceivableId,'rx1');});
test('full collection closes due and sets balance to zero',async()=>{const x=setup({fields:{collectAmt:'400'},extra:{'receivables/rx1':due}});await x.call('saveCollect');assert.equal(x.data.get('receivables/rx1').amount,0);assert.equal(x.data.get('receivables/rx1').status,'collected');});
test('collection cannot exceed fresh database balance or collect settled dues',async()=>{for(const r of [{...due,amount:200},{...due,status:'collected'}]){const x=setup({extra:{'receivables/rx1':r}});await x.call('saveCollect');assert.equal(by(x,'payments').length,0);assert.equal(lastError(x),'error');}});
test('failed collection leaves payment and due unchanged',async()=>{const x=setup({fail:true,extra:{'receivables/rx1':due}});await x.call('saveCollect');assert.equal(by(x,'payments').length,0);assert.equal(x.data.get('receivables/rx1').amount,400);assert.equal(x.closed.length,0);});
test('a changed plan price rejects stale payment form',async()=>{const x=setup({extra:{'plans/p1':{name:'Monthly',price:1100,days:30}}});await x.call('savePayment');assert.equal(x.commits(),0);assert.equal(lastError(x),'error');});
test('a changed plan price leaves the original sale and full payment intact',async()=>{
  const x=setup({fields:{payAmt:'1000',payDue:'0'}});
  await x.call('savePayment');
  x.S.plans[0].price=2000;
  assert.equal(x.S.payments[0].planPrice,1000);
  assert.equal(x.S.payments[0].dueAtSale,0);
  assert.equal(by(x,'receivables').length,0);
});
test('reception can register and collect, but cannot give discounts',async()=>{
  const x=setup({role:'receptionist'});
  await x.call('saveMember');
  assert.equal(x.commits(),1);
  const member=x.data.get('members/ML002');
  assert.equal(x.data.get('payments/'+member.membershipPaymentId).amount,600);
  assert.equal(x.data.get('receivables/'+member.membershipDueId).amount,400);
  const y=setup({role:'receptionist',fields:{payDue:'0',mPayDue:'0'}});
  await y.call('saveMember');
  await y.call('savePayment');
  assert.equal(y.commits(),0);
  assert.match(y.toasts.at(-1).msg,/admin/);
  const z=setup({role:'receptionist',extra:{'receivables/rx1':due}});
  await z.call('saveCollect');
  assert.equal(z.data.get('receivables/rx1').lastCollectionId,'pay_RCP0001');
});
test('trainer cannot start financial transactions',async()=>{
  const x=setup({role:'trainer',extra:{'receivables/rx1':due}});
  for(const fn of ['saveMember','savePayment','saveCollect']) await x.call(fn);
  assert.equal(x.attempts(),0);
});
test('contact edits preserve paid membership dates and cannot reassign plans at reception',async()=>{
  const x=setup({role:'receptionist'});
  x.S.editMemberId='ML001';
  Object.assign(x.S.members[0],{joinDate:'2027-01-01',expiryDate:'2027-06-01'});
  x.data.get('members/ML001').expiryDate='2027-06-01';
  await x.call('saveMember');
  assert.equal(x.data.get('members/ML001').expiryDate,'2027-06-01');
  assert.equal(x.data.get('members/ML001').phone,'9876543210');
  const y=setup({role:'receptionist'});
  y.S.editMemberId='ML001';
  y.S.members[0].joinDate='2026-12-12';
  await y.call('saveMember');
  assert.equal(y.data.get('members/ML001').phone,'123');
  assert.equal(lastError(y),'error');
});

for (const [label, expiry, payDate, days, expectedFrom, expectedEnd] of [
  ['early payment before the new year','2027-01-15','2026-12-25',30,'2027-01-16','2027-02-14'],
  ['payment on the last valid day','2027-01-31','2027-01-31',30,'2027-02-01','2027-03-02'],
  ['expired membership','2027-01-31','2027-02-01',30,'2027-02-01','2027-03-03'],
  ['missing prior expiry',null,'2027-01-01',30,'2027-01-01','2027-01-31'],
  ['leap day','2028-02-28','2028-02-01',1,'2028-02-29','2028-02-29'],
  ['annual plan starting after leap day','2028-02-29','2028-02-01',365,'2028-03-01','2029-02-28'],
  ['year boundary','2027-12-31','2027-12-01',90,'2028-01-01','2028-03-30'],
]) {
  test('renewal dates for ' + label,async()=>{
    const x=setup({role:'receptionist',expiry,days,fields:{payDate},repeat:true});
    await x.call('savePayment');
    assert.equal(x.commits(),1);
    const p=x.S.payments[0];
    assert.equal(p.date,payDate);
    assert.equal(p.validFrom,expectedFrom);
    assert.equal(p.expiryDate,expectedEnd);
    assert.equal(x.data.get('members/ML001').expiryDate,expectedEnd);
    assert.equal(x.S.receivables[0].createdAt,payDate);
    assert.equal(lastError(x),'success');
  });
}

test('invalid stored dates, payment dates and durations cannot create a receipt',async()=>{
  for (const args of [{expiry:'2027-02-29'},{expiry:'31/01/2027'},{expiry:'invalid'},
    {fields:{payDate:'2027-02-30'}},{days:0},{days:1.5},{days:999999999}]) {
    const x=setup(args);
    const before=structuredClone(x.data);
    await x.call('savePayment');
    assert.equal(x.commits(),0);
    assert.deepEqual(x.data,before);
    assert.equal(lastError(x),'error');
  }
});

test('an intervening renewal or plan change stops a stale payment before any writes',async()=>{
  for (const [key,changes] of [['members/ML001',{expiryDate:'2027-03-02'}],
    ['members/ML001',{membershipPaymentId:'pay_RCP0002'}],['plans/p1',{days:90}]]) {
    const x=setup();
    Object.assign(x.data.get(key),changes);
    const before=structuredClone(x.data);
    await x.call('savePayment');
    assert.equal(x.commits(),0);
    assert.deepEqual(x.data,before);
    assert.equal(x.closed.length,0);
    assert.match(x.toasts.at(-1).msg,/changed/i);
  }
});

test('a due collection never extends the original membership',async()=>{
  const x=setup({extra:{'receivables/rx1':due}});
  const before=structuredClone(x.data.get('members/ML001'));
  await x.call('saveCollect');
  assert.deepEqual(x.data.get('members/ML001'),before);
  assert.equal(x.S.payments[0].expiryDate,'');
  assert.equal(x.S.payments[0].validFrom,undefined);
});

test('unpaid admission records the admin discount separately from the pending due',async()=>{
  const x=setup({fields:{mPayAmt:'0',mPayDue:'700'}});
  await x.call('saveMember');
  assert.equal(x.data.get('members/ML002').initialDiscount,300);
  assert.equal(by(x,'payments').length,0);
  assert.equal(by(x,'receivables')[0][1].amount,700);
});
