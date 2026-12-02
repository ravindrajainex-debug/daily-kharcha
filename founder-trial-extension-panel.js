// Founder trial extension panel (testing prototype).
// Connect only after founder_extend_company_trial RPC has passed authorization and SQL tests.
export async function renderFounderTrialExtensions(client, root) {
 root.replaceChildren();
 const el=(tag,text,parent=root)=>{const n=document.createElement(tag);n.textContent=text;parent.append(n);return n;};
 el('h3','Founder — Trial Extensions');
 const info=el('p','Extension is draft-only until the secure database function is deployed.');
 const list=el('select','');
 const reason=el('input','');reason.placeholder='Extension reason (5–500 characters)';reason.maxLength=500;
 const date=el('input','');date.type='date';
 const submit=el('button','Extend Trial');submit.type='button';submit.disabled=true;
 const status=el('p','');
 const {data,error}=await client.from('companies').select('id,company_name,status,approved_at').eq('status','active').order('company_name');
 if(error){status.textContent='Unable to load approved companies.';return;}
 for(const company of (data||[]).filter(c=>c.approved_at)){const option=document.createElement('option');option.value=company.id;option.textContent=company.company_name;list.append(option);}
 if(!list.options.length){status.textContent='No approved companies found.';return;}
 status.textContent='Safe preview only. Activation requires backend security tests.';
 // Intentionally disabled: never use the browser as a founder authorization boundary.
 void info;void reason;void date;void submit;
}
