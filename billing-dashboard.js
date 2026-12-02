// Prototype module; not wired into production. Uses authenticated Supabase client.
export async function renderBillingDashboard(client, root, {companyId, founder=false}={}) {
 root.replaceChildren();
 const el=(tag,value,parent=root)=>{const n=document.createElement(tag);n.textContent=value;parent.append(n);return n;};
 const money=n=>new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(Number(n)/100);
 const date=v=>v?new Date(v).toLocaleDateString('en-IN'):'—';
 el('h2',founder?'Founder Revenue Dashboard':'Subscription & Payments');
 if(!founder&&!companyId){el('p','Select your company first.');return;}
 let q=client.from('billing_payments').select('company_id,plan_code,period,amount_paise,verified_at,created_at').order('created_at',{ascending:false}).limit(100);
 if(!founder)q=q.eq('company_id',companyId);
 const [payments,plans,subscription]=await Promise.all([q,client.from('billing_plans').select('*').eq('enabled',true),founder?Promise.resolve({data:null}):client.from('company_subscriptions').select('*').eq('company_id',companyId).maybeSingle()]);
 if(payments.error||plans.error||subscription.error){el('p','Billing data unavailable. Please try again later.');return;}
 if(founder){el('p','Verified receipts (latest 100 records only): '+money(payments.data.filter(p=>p.verified_at).reduce((s,p)=>s+Number(p.amount_paise),0)));}
 else {
 const s=subscription.data;
 el('p','Current plan: '+(s?.plan_code||'Trial / not assigned'));
 el('p','Paid until: '+date(s?.paid_until));
 el('p','Extension until: '+date(s?.extension_until));
 if(s?.lifetime_free)el('p','Lifetime free access');
 el('p','Trial expiry will appear after server-side entitlement integration.');
 el('h3','Available plans');
 for(const p of plans.data){el('p',p.code+' — '+money(p.monthly_paise)+' / month or '+money(p.yearly_paise)+' / year');}
 const b=el('button','Online renewal not yet available');b.disabled=true;
 }
 el('h3','Payment history (latest 100)');
 const table=el('table','');
 const header=el('tr','',table);
 for(const h of ['Company','Plan','Period','Amount','Status','Date'])el('th',h,header);
 for(const p of payments.data){const tr=el('tr','',table);for(const v of [p.company_id,p.plan_code,p.period,money(p.amount_paise),p.verified_at?'Verified':'Pending',date(p.created_at)])el('td',v,tr);}
 if(!payments.data.length)el('p','No payment records yet.');
}
// RLS is the authorization boundary; founder flag only changes presentation.
// Full revenue aggregation, entitlement endpoint, checkout and invoices remain pending.
