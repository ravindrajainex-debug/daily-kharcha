// Server RPC enforces founder authorization. Deploy backend before enabling production.
export async function renderFounderTrialExtensions(client, root) {
 root.replaceChildren();
 const el=(tag,text,parent=root)=>{const n=document.createElement(tag);n.textContent=text;parent.append(n);return n;};
 el('h3','Founder — Trial Extensions');
 el('p','Extend an approved company trial. Existing expiry will not be shortened. Dates use India Standard Time.');
 const list=el('select','');list.setAttribute('aria-label','Company');
 const reason=el('input','');reason.placeholder='Extension reason (5–500 characters)';reason.maxLength=500;reason.setAttribute('aria-label','Extension reason');
 const date=el('input','');date.type='date';date.setAttribute('aria-label','New expiry date');
 const submit=el('button','Extend Trial');submit.type='button';submit.disabled=true;
 const status=el('p','');status.setAttribute('role','status');
 const {data,error}=await client.from('companies').select('id,company_name,status,approved_at').eq('status','active').order('company_name');
 if(error){status.textContent='Unable to load approved companies.';return;}
 for(const company of (data||[]).filter(c=>c.approved_at)){const option=document.createElement('option');option.value=company.id;option.textContent=company.company_name;list.append(option);}
 if(!list.options.length){status.textContent='No approved companies found.';return;}
 submit.disabled=false;
 submit.onclick=async()=>{
  const why=reason.value.trim(),until=new Date(date.value+'T23:59:59.999+05:30');
  if(!list.value||!Number.isFinite(until.getTime())||until.getTime()<=Date.now()||why.length<5||why.length>500){status.textContent='Choose a future expiry date and enter a valid reason.';return;}
  if(!confirm('Extend trial for '+list.selectedOptions[0].textContent+' through '+date.value+' (IST)?'))return;
  submit.disabled=true;status.textContent='Saving…';
  try{
   const {data:expiry,error:err}=await client.rpc('founder_extend_company_trial',{p_company:list.value,p_until:until.toISOString(),p_reason:why});
   if(err)throw err;
   status.textContent='Trial extension saved through '+new Date(expiry).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'});
   reason.value='';
  }catch(err){status.textContent='Extension could not be saved. Verify backend availability and founder permissions.';}
  finally{submit.disabled=false;}
 };
}
