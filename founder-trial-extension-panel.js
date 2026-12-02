// Server RPC enforces founder authorization. Deploy backend before enabling production.
export async function renderFounderTrialExtensions(client, root) {
 root.replaceChildren();
 const el=(tag,text,parent=root)=>{const n=document.createElement(tag);n.textContent=text;parent.append(n);return n;};
 el('h3','Founder — Trial Extensions');
 el('p','Extend an approved company trial. Existing expiry will not be shortened. Dates use India Standard Time.');
 const fields=el('div','');fields.style.cssText='display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;align-items:end';
 const field=(label,tag)=>{const wrap=el('label','',fields);wrap.style.cssText='display:grid;gap:6px;font-weight:600';el('span',label,wrap);const input=el(tag,'',wrap);input.style.cssText='width:100%;box-sizing:border-box;padding:12px;border:1px solid #cbd8d1;border-radius:8px;font:inherit;color:inherit;background:transparent';return input;};
 const list=field('Company','select');list.setAttribute('aria-label','Company');
 const reason=field('Extension reason','input');reason.placeholder='Extension reason (5–500 characters)';reason.maxLength=500;reason.setAttribute('aria-label','Extension reason');
 const date=field('New expiry date (DD-MM-YYYY)','input');date.type='text';date.placeholder='DD-MM-YYYY';date.inputMode='numeric';date.maxLength=10;date.setAttribute('aria-label','New expiry date');
 const submit=el('button','Extend Trial',fields);submit.style.cssText='background:#215547;color:white;border:0;border-radius:8px;padding:13px 18px;font:inherit;font-weight:600;cursor:pointer';submit.type='button';submit.disabled=true;
 const status=el('p','');status.setAttribute('role','status');
 const {data,error}=await client.from('companies').select('id,company_name,status,approved_at').eq('status','active').order('company_name');
 if(error){status.textContent='Unable to load approved companies.';return;}
 for(const company of (data||[]).filter(c=>c.approved_at)){const option=document.createElement('option');option.value=company.id;option.textContent=company.company_name;list.append(option);}
 if(!list.options.length){status.textContent='No approved companies found.';return;}
 const current=el('p','Loading current access…');current.setAttribute('role','status');
 const fmt=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',day:'2-digit',month:'2-digit',year:'numeric'});
 let request=0;
 const refresh=async()=>{
  const token=++request,id=list.value;
  current.textContent='Loading current access…';
  const {data:sub,error:err}=await client.from('company_subscriptions').select('paid_until,extension_until,lifetime_free').eq('company_id',id).maybeSingle();
  if(token!==request)return;
  if(err){current.textContent='Current access could not be loaded.';return;}
  if(sub?.lifetime_free){current.textContent='Current access: Lifetime free';return;}
  const company=data.find(c=>c.id===id);
  const base=new Date(company.approved_at);
  const day=base.getUTCDate();base.setUTCDate(1);base.setUTCMonth(base.getUTCMonth()+3);
  const last=new Date(base);last.setUTCMonth(last.getUTCMonth()+1,0);base.setUTCDate(Math.min(day,last.getUTCDate()));
  const end=new Date(Math.max(base.getTime(),Date.parse(sub?.paid_until)||0,Date.parse(sub?.extension_until)||0));
  current.textContent='Access valid until '+fmt.format(end).replaceAll('/','-')+' • '+Math.max(0,Math.ceil((end.getTime()-Date.now())/86400000))+' days remaining';
 };
 list.addEventListener('change',refresh);await refresh();
 submit.disabled=false;
 submit.onclick=async()=>{
  const why=reason.value.trim(),parts=/^(\d{2})-(\d{2})-(\d{4})$/.exec(date.value.trim());
  const until=new Date(parts?parts[3]+'-'+parts[2]+'-'+parts[1]+'T23:59:59.999+05:30':'invalid');
  if(!parts||!Number.isFinite(until.getTime())||fmt.format(until).replaceAll('/','-')!==date.value.trim()){status.textContent='Enter a valid date in DD-MM-YYYY format.';return;}
  if(!list.value||!Number.isFinite(until.getTime())||until.getTime()<=Date.now()||why.length<5||why.length>500){status.textContent='Choose a future expiry date and enter a valid reason.';return;}
  if(!confirm('Extend trial for '+list.selectedOptions[0].textContent+' through '+date.value+' (IST)?'))return;
  submit.disabled=true;status.textContent='Saving…';
  try{
   const {data:expiry,error:err}=await client.rpc('founder_extend_company_trial',{p_company:list.value,p_until:until.toISOString(),p_reason:why});
   if(err)throw err;
   status.textContent='Trial extension saved through '+new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',day:'2-digit',month:'2-digit',year:'numeric'}).format(new Date(expiry)).replaceAll('/','-');
   reason.value='';await refresh();
  }catch(err){status.textContent='Extension could not be saved. Verify backend availability and founder permissions.';}
  finally{submit.disabled=false;}
 };
}
