/* Daily Kharcha — Finance module (Phase 2 Step 3)
 * Moves Salary into a Finance hub: Summary, Salary (legacy editor + compensation),
 * Salary Slips, Tax, Petty Cash / Advance. Exposes window.DKFinance.
 */
(function () {
  'use strict';
  const $id = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ctx = () => (window.DK && window.DK.getContext ? window.DK.getContext() : {});
  const DEMO = () => !!ctx().demoMode;
  const ROLE = () => String((ctx().membership && ctx().membership.role) || ctx().demoRole || '').toLowerCase();
  const FIN = () => ['company_owner', 'owner', 'company_admin', 'admin', 'hr_admin', 'hr', 'finance_admin', 'finance', 'accounts'].includes(ROLE());
  const FINANCE_ONLY = () => FIN();
  const MANAGER = () => FIN() || ['manager', 'department_head', 'team_leader', 'team_lead', 'director', 'senior_manager', 'deputy_manager'].includes(ROLE());
  const toast = (t, err) => (window.DKDash && window.DKDash.toast ? window.DKDash.toast(t, err) : console.log(t));
  const money = (n) => '₹' + (Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const pad = (n) => String(n).padStart(2, '0');
  const localDate = (d) => { d = d || new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  const statusLabel = (s) => String(s || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const SUBTABS = [['summary', 'Summary'], ['salary', 'Salary'], ['slips', 'Salary Slips'], ['tax', 'Tax'], ['advances', 'Petty Cash / Advance']];
  const csvCell = (v) => { let s = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };

  let currentSub = 'summary';
  let currentYear = new Date().getFullYear();
  let ledgerFilter = 'all';
  let ledgerRows = [];
  let advancePolicy = null;

  function buildTab() {
    if ($id('financeTab')) return;
    const sec = document.createElement('section');
    sec.id = 'financeTab';
    sec.className = 'panel hidden';
    sec.innerHTML = `<div class="dk-fin-head"><h3>Finance</h3><div class="dk-tabs" id="dkFinTabs">${SUBTABS.map(([k, l]) => `<button type="button" class="dk-tab" data-fin-tab="${k}">${l}</button>`).join('')}</div></div><div id="dkFinBody"></div>`;
    const mount = document.querySelector('.app-content');
    if (mount) mount.appendChild(sec);
    // Move the legacy salary editor inside the Finance salary pane
    const salaryTab = $id('salaryTab');
    if (salaryTab && salaryTab.parentNode !== sec) {
      const pane = document.createElement('div');
      pane.id = 'dkFinSalaryPane';
      pane.className = 'dk-fin-salary-pane';
      sec.appendChild(pane);
      pane.appendChild(salaryTab);
    }
    sec.querySelectorAll('[data-fin-tab]').forEach(b => b.onclick = () => { currentSub = b.dataset.finTab; render(); });
  }

  function open(sub) {
    buildTab();
    if (DEMO()) { currentSub = sub || currentSub; toast('Demo preview — sign in with a real account to open Finance.'); return; }
    if (sub) currentSub = sub;
    if (window.DKShell && window.DKShell.showFinanceTab) window.DKShell.showFinanceTab(currentSub);
    else render();
  }
  function onShow(sub) {
    buildTab();
    if (sub) currentSub = sub;
    if (window.DKShell && window.DKShell.showFinanceTab) {
      // Show the subtab bar and let render() decide pane visibility
      const ft = $id('financeTab'); if (ft) ft.classList.remove('hidden');
    }
    render();
  }

  function setActiveTabButtons() {
    document.querySelectorAll('[data-fin-tab]').forEach(b => b.classList.toggle('active', b.dataset.finTab === currentSub));
    document.querySelectorAll('#appTabs [data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === 'finance'));
    const head = $id('pageHead'); if (head) head.classList.add('hidden');
  }

  async function render() {
    buildTab(); setActiveTabButtons();
    const body = $id('dkFinBody'), salaryTab = $id('salaryTab');
    if (!body) return;
    const isSalary = currentSub === 'salary';
    if (salaryTab) salaryTab.classList.toggle('hidden', !isSalary);
    const ft = $id('financeTab'); if (ft && !DEMO()) ft.classList.remove('hidden');
    body.classList.toggle('hidden', isSalary && DEMO());
    if (DEMO()) { renderDemo(body); return; }
    if (currentSub === 'summary') await renderSummary(body);
    else if (currentSub === 'salary') await renderSalary(body);
    else if (currentSub === 'slips') await renderSlips(body);
    else if (currentSub === 'tax') await renderTax(body);
    else if (currentSub === 'advances') await renderAdvances(body);
  }
  function renderDemo(body) {
    body.innerHTML = '<div class="dk-card"><div class="dk-section-head"><h3>Finance (Demo)</h3></div><p class="dk-muted">Demo preview — sign in with a real account to load summary, payslips, compensation and petty cash requests.</p><div class="dk-stat-grid"><div class="dk-stat"><small>Last pay cycle</small><strong>Nov 2026</strong></div><div class="dk-stat"><small>Working days</small><strong>22</strong></div><div class="dk-stat"><small>LOP days</small><strong>0</strong></div><div class="dk-stat"><small>Payment</small><strong>Paid</strong></div></div></div>';
  }

  /* ---------------- Summary ---------------- */
  async function renderSummary(body) {
    const c = ctx(); body.innerHTML = '<div class="dk-card"><div class="dk-empty">Loading finance summary…</div></div>';
    try {
      const [sumRes, bankRes] = await Promise.all([
        c.client.rpc('finance_summary', { p_company: c.activeCompany.id }),
        c.client.rpc('my_bank_details_masked', { p_company: c.activeCompany.id })
      ]);
      if (sumRes.error) throw sumRes.error;
      const s = sumRes.data || {};
      const bank = bankRes.error ? { has_details: false } : (bankRes.data || {});
      const st = s.statutory || {};
      body.innerHTML = `
        <div class="dk-card">
          <div class="dk-section-head"><h3>Pay Summary</h3><span class="dk-chip status-${esc(s.payment_status || 'pending')}">${esc(statusLabel(s.payment_status || 'pending'))}</span></div>
          <div class="dk-stat-grid">
            <div class="dk-stat"><small>Last pay cycle</small><strong>${s.has_slip ? esc(s.salary_month || '—') : '—'}</strong><span>${s.pay_cycle_start ? esc(s.pay_cycle_start) + ' → ' + esc(s.pay_cycle_end || '—') : ''}</span></div>
            <div class="dk-stat"><small>Working days</small><strong>${s.working_days != null ? esc(s.working_days) : '—'}</strong><span>${s.paid_days != null ? 'Paid days: ' + esc(s.paid_days) : ''}</span></div>
            <div class="dk-stat"><small>Loss of pay</small><strong>${esc(s.lop_days != null ? s.lop_days : 0)}</strong><span>days</span></div>
            <div class="dk-stat"><small>Payment</small><strong>${esc(statusLabel(s.payment_status || 'pending'))}</strong><span>${s.paid_at ? 'Paid on ' + new Date(s.paid_at).toLocaleDateString('en-IN') : 'Not paid yet'}</span></div>
          </div>
        </div>
        <div class="dk-card">
          <div class="dk-section-head"><h3>Statutory & Compensation</h3></div>
          <div class="dk-stat-grid">
            <div class="dk-stat"><small>TDS</small><strong>${money(st.tds)}</strong></div>
            <div class="dk-stat"><small>PF</small><strong>${money(st.pf)}</strong></div>
            <div class="dk-stat"><small>ESIC</small><strong>${money(st.esic)}</strong></div>
            <div class="dk-stat"><small>Monthly gross</small><strong>${s.compensation ? money(s.compensation.monthly_gross) : '—'}</strong><span>${s.compensation ? 'Annual CTC ' + money(s.compensation.annual_ctc) : 'No compensation set'}</span></div>
          </div>
        </div>
        <div class="dk-card">
          <div class="dk-section-head"><h3>PAN & Bank Details</h3><span class="dk-muted">Encrypted at rest · masked</span></div>
          <div class="dk-kv">
            <div><small>PAN</small><strong>${esc(bank.pan_masked || 'Not provided')}</strong></div>
            <div><small>Bank account</small><strong>${esc(bank.bank_account_masked || 'Not provided')}</strong></div>
            <div><small>IFSC</small><strong>${esc(bank.ifsc || '—')}</strong></div>
            <div><small>Bank</small><strong>${esc(bank.bank_name || '—')}</strong></div>
          </div>
          <form id="dkBankForm" class="dk-form-grid">
            <label>PAN <input type="text" id="dkBankPan" maxlength="10" placeholder="ABCDE1234F" autocomplete="off"></label>
            <label>Bank account <input type="text" id="dkBankAcct" maxlength="34" autocomplete="off"></label>
            <label>IFSC <input type="text" id="dkBankIfsc" maxlength="11" placeholder="HDFC0001234" autocomplete="off"></label>
            <label>Bank name <input type="text" id="dkBankName" maxlength="100"></label>
            <label>Account holder <input type="text" id="dkBankHolder" maxlength="120"></label>
            <div class="dk-form-actions"><button type="submit" class="dk-btn primary">Save Bank Details</button></div>
          </form>
        </div>`;
      $id('dkBankForm').onsubmit = async (e) => {
        e.preventDefault();
        try {
          const { error } = await c.client.rpc('company_save_bank_details', {
            p_company: c.activeCompany.id,
            p_pan: $id('dkBankPan').value.trim() || null,
            p_bank_account: $id('dkBankAcct').value.trim() || null,
            p_ifsc: $id('dkBankIfsc').value.trim() || null,
            p_bank_name: $id('dkBankName').value.trim() || null,
            p_account_holder: $id('dkBankHolder').value.trim() || null,
            p_user: null
          });
          if (error) throw error;
          toast('Bank details saved (encrypted).'); renderSummary(body);
        } catch (err) { toast(err.message || 'Could not save bank details', true); }
      };
    } catch (e) {
      body.innerHTML = '<div class="dk-card"><div class="dk-empty">' + esc(e.message || 'Unable to load finance summary') + '</div></div>';
    }
  }

  /* ---------------- Salary + Compensation ---------------- */
  async function renderSalary(body) {
    const c = ctx();
    body.innerHTML = '<div class="dk-card"><div class="dk-section-head"><h3>Compensation</h3></div><div id="dkCompArea" class="dk-empty">Loading compensation…</div></div>';
    const area = $id('dkCompArea');
    try {
      if (FINANCE_ONLY()) {
        const { data, error } = await c.client.rpc('company_compensation_list', { p_company: c.activeCompany.id });
        if (error) throw error;
        const list = Array.isArray(data) ? data : [];
        area.classList.remove('dk-empty');
        area.innerHTML = `
          <form id="dkCompForm" class="dk-form-grid">
            <label>Employee <select id="dkCompUser" required>${list.map(e => `<option value="${esc(e.user_id)}">${esc(e.full_name || e.user_id)}${e.designation ? ' · ' + esc(e.designation) : ''}</option>`).join('')}</select></label>
            <label>Effective from <input type="date" id="dkCompFrom" value="${localDate()}" required></label>
            <label>Basic <input type="number" id="dkCompBasic" min="0" step="0.01" value="0"></label>
            <label>HRA <input type="number" id="dkCompHra" min="0" step="0.01" value="0"></label>
            <label>Conveyance <input type="number" id="dkCompConv" min="0" step="0.01" value="0"></label>
            <label>Special allowance <input type="number" id="dkCompSpecial" min="0" step="0.01" value="0"></label>
            <label>Other allowance <input type="number" id="dkCompOther" min="0" step="0.01" value="0"></label>
            <label>Monthly gross (0 = auto) <input type="number" id="dkCompGross" min="0" step="0.01" value="0"></label>
            <label>Annual CTC <input type="number" id="dkCompCtc" min="0" step="0.01"></label>
            <label>Notes <input type="text" id="dkCompNotes" maxlength="300"></label>
            <div class="dk-form-actions"><button type="submit" class="dk-btn primary">Save Compensation</button></div>
          </form>
          <div class="table-wrap"><table class="dk-table"><thead><tr><th>Employee</th><th>Current monthly gross</th><th>Annual CTC</th><th>Effective from</th></tr></thead><tbody>
            ${list.map(e => `<tr><td>${esc(e.full_name)}</td><td>${e.current ? money(e.current.monthly_gross) : '—'}</td><td>${e.current ? money(e.current.annual_ctc) : '—'}</td><td>${e.current ? esc(e.current.effective_from) : '—'}</td></tr>`).join('')}
          </tbody></table></div>
          <div id="dkCompHistory"></div>`;
        $id('dkCompForm').onsubmit = async (e) => {
          e.preventDefault();
          try {
            const { error } = await c.client.rpc('company_save_compensation', {
              p_company: c.activeCompany.id, p_user: $id('dkCompUser').value, p_effective_from: $id('dkCompFrom').value,
              p_basic: Number($id('dkCompBasic').value) || 0, p_hra: Number($id('dkCompHra').value) || 0,
              p_conveyance: Number($id('dkCompConv').value) || 0, p_special_allowance: Number($id('dkCompSpecial').value) || 0,
              p_other_allowance: Number($id('dkCompOther').value) || 0, p_monthly_gross: Number($id('dkCompGross').value) || 0,
              p_annual_ctc: $id('dkCompCtc').value ? Number($id('dkCompCtc').value) : null, p_notes: $id('dkCompNotes').value.trim() || null
            });
            if (error) throw error;
            toast('Compensation saved.'); renderSalary(body);
          } catch (err) { toast(err.message || 'Save failed', true); }
        };
      } else {
        const { data, error } = await c.client.rpc('my_compensation', { p_company: c.activeCompany.id });
        if (error) throw error;
        const cur = data && data.current, hist = (data && data.history) || [];
        area.classList.remove('dk-empty');
        area.innerHTML = !cur && !hist.length
          ? '<div class="dk-empty">No compensation structure has been published yet.</div>'
          : `<div class="dk-kv">${cur ? `<div><small>Monthly gross</small><strong>${money(cur.monthly_gross)}</strong></div><div><small>Annual CTC</small><strong>${money(cur.annual_ctc)}</strong></div><div><small>Basic</small><strong>${money(cur.basic)}</strong></div><div><small>HRA</small><strong>${money(cur.hra)}</strong></div><div><small>Effective from</small><strong>${esc(cur.effective_from)}</strong></div>` : ''}</div>
             <h4>Revision history</h4><div class="table-wrap"><table class="dk-table"><thead><tr><th>Revised on</th><th>Effective from</th><th>Revision</th><th>Monthly gross</th><th>Annual CTC</th></tr></thead><tbody>
             ${hist.map(h => `<tr><td>${new Date(h.changed_at).toLocaleDateString('en-IN')}</td><td>${esc(h.effective_from)}</td><td>#${esc(h.revision_no)}</td><td>${money(h.monthly_gross)}</td><td>${money(h.annual_ctc)}</td></tr>`).join('') || '<tr><td colspan="5" class="dk-empty">No revisions yet.</td></tr>'}
             </tbody></table></div>`;
      }
    } catch (e) { area.textContent = e.message || 'Unable to load compensation'; }
  }

  /* ---------------- Salary Slips ---------------- */
  async function renderSlips(body) {
    const c = ctx();
    body.innerHTML = `<div class="dk-card"><div class="dk-section-head"><h3>Salary Slips</h3><div class="dk-row-actions"><label class="dk-inline-field">Year <input type="number" id="dkSlipYear" min="2020" max="2100" value="${currentYear}" style="width:90px"></label>${FINANCE_ONLY() ? '<label class="dk-check small"><input type="checkbox" id="dkSlipsCompany"> Company-wide</label>' : ''}</div></div><div id="dkSlipList" class="dk-list"><div class="dk-empty">Loading salary slips…</div></div><div id="dkSlipViewer"></div></div>`;
    const load = async () => {
      currentYear = Number($id('dkSlipYear').value) || currentYear;
      const companyWide = $id('dkSlipsCompany') && $id('dkSlipsCompany').checked;
      const list = $id('dkSlipList');
      list.innerHTML = '<div class="dk-empty">Loading…</div>';
      try {
        let rows;
        if (companyWide) {
          const r = await c.client.rpc('company_salary_slips', { p_company: c.activeCompany.id, p_year: currentYear });
          if (r.error) throw r.error; rows = r.data || [];
        } else {
          const r = await c.client.rpc('my_salary_slips', { p_company: c.activeCompany.id, p_year: currentYear });
          if (r.error) throw r.error; rows = r.data || [];
        }
        if (!rows.length) { list.innerHTML = '<div class="dk-empty">No approved salary slips for ' + esc(currentYear) + '.</div>'; return; }
        list.innerHTML = rows.map(s => `<div class="dk-list-row"><div><strong>${esc(s.salary_month)}</strong>${companyWide ? ' · ' + esc(s.employee_name || '') : ''} <span class="dk-chip status-${esc(s.payment_status || 'pending')}">${esc(statusLabel(s.payment_status || 'pending'))}</span><span class="dk-muted">${s.working_days != null ? 'Working days ' + esc(s.working_days) + ' · LOP ' + esc(s.lop_days || 0) : ''}</span></div><div class="dk-row-actions"><button type="button" class="dk-btn ghost small" data-view-slip="${esc(s.id)}">View</button>${companyWide && FINANCE_ONLY() && s.payment_status !== 'paid' ? `<button type="button" class="dk-btn primary small" data-pay-slip="${esc(s.id)}">Mark Paid</button>` : ''}</div></div>`).join('');
        list.querySelectorAll('[data-view-slip]').forEach(b => b.onclick = () => viewSlip(b.dataset.viewSlip));
        list.querySelectorAll('[data-pay-slip]').forEach(b => b.onclick = async () => {
          try {
            const { error } = await c.client.rpc('company_save_salary_meta', { p_slip_id: b.dataset.paySlip, p_mark_paid: true });
            if (error) throw error; toast('Salary slip marked as paid.'); load();
          } catch (e) { toast(e.message || 'Failed', true); }
        });
      } catch (e) { list.innerHTML = '<div class="dk-empty">' + esc(e.message || 'Unable to load salary slips') + '</div>'; }
    };
    $id('dkSlipYear').onchange = load;
    if ($id('dkSlipsCompany')) $id('dkSlipsCompany').onchange = load;
    load();
  }
  async function viewSlip(slipId) {
    const c = ctx(), viewer = $id('dkSlipViewer');
    viewer.innerHTML = '<div class="dk-card"><div class="dk-empty">Loading slip…</div></div>';
    try {
      const { data, error } = await c.client.rpc('salary_slip_detail', { p_slip_id: slipId });
      if (error) throw error;
      const d = data.details || {};
      const labelMap = { salaryEmpId: 'Employee ID', salaryEmployee: 'Employee Name', salaryDepartment: 'Department', salaryDoj: 'Date of Joining', salaryMonth: 'Month', salaryDays: 'Days', salaryUan: 'UAN', salaryEsi: 'ESI No.', salaryBasic: 'Basic', salaryHra: 'HRA', salaryConveyance: 'Conveyance', salaryTa: 'TA', salarySpecial: 'Special Allowance', salaryLeave: 'Leave', salaryTds: 'TDS', salaryEsic: 'ESIC', salaryPf: 'PF', salaryAdvance: 'Advances', salaryOthers: 'Others', salaryWelfare: 'Welfare Fund' };
      const rows = Object.keys(labelMap).filter(k => d[k] != null && d[k] !== '').map(k => {
        const moneyField = !['salaryEmpId', 'salaryEmployee', 'salaryDepartment', 'salaryDoj', 'salaryMonth', 'salaryDays', 'salaryUan', 'salaryEsi'].includes(k);
        return `<tr><td>${esc(labelMap[k])}</td><td style="text-align:right">${moneyField ? money(d[k]) : esc(d[k])}</td></tr>`;
      }).join('');
      viewer.innerHTML = `<div class="dk-card dk-slip-card"><div class="dk-section-head"><h3>Payslip · ${esc(data.salary_month)} · ${esc(data.employee_name || '')}</h3>
        <div class="dk-row-actions"><button type="button" class="dk-btn primary small" id="dkSlipPrint">Download / Print</button><button type="button" class="dk-btn ghost small" id="dkSlipClose">Close</button></div></div>
        <div class="dk-kv"><div><small>Status</small><strong>${esc(statusLabel(data.payment_status || data.status))}</strong></div><div><small>Working days</small><strong>${data.working_days != null ? esc(data.working_days) : '—'}</strong></div><div><small>LOP days</small><strong>${esc(data.lop_days != null ? data.lop_days : 0)}</strong></div><div><small>Paid days</small><strong>${data.paid_days != null ? esc(data.paid_days) : '—'}</strong></div></div>
        <div class="table-wrap"><table class="dk-table"><tbody>${rows || '<tr><td colspan="2" class="dk-empty">No details recorded.</td></tr>'}</tbody></table></div></div>`;
      viewer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      $id('dkSlipClose').onclick = () => { viewer.innerHTML = ''; };
      $id('dkSlipPrint').onclick = () => printSlip(data, d, labelMap);
    } catch (e) { viewer.innerHTML = '<div class="dk-card"><div class="dk-empty">' + esc(e.message || 'Unable to view slip') + '</div></div>'; }
  }
  function printSlip(data, d, labelMap) {
    const c = ctx();
    const rows = Object.keys(labelMap).filter(k => d[k] != null && d[k] !== '').map(k => {
      const moneyField = !['salaryEmpId', 'salaryEmployee', 'salaryDepartment', 'salaryDoj', 'salaryMonth', 'salaryDays', 'salaryUan', 'salaryEsi'].includes(k);
      return `<tr><td>${esc(labelMap[k])}</td><td style="text-align:right">${moneyField ? money(d[k]) : esc(d[k])}</td></tr>`;
    }).join('');
    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>Payslip ${esc(data.salary_month)}</title><style>@page{size:A4 portrait;margin:16mm}body{font-family:Segoe UI,Arial,sans-serif;color:#111;font-size:13px}h1{font-size:18px;margin:0 0 2px}p.sub{margin:0 0 14px;color:#555}table{width:100%;border-collapse:collapse}td{border-bottom:1px solid #ddd;padding:7px 6px}.foot{margin-top:18px;color:#666;font-size:11px}@media print{.noprint{display:none}}</style></head><body><h1>${esc(c.activeCompany && c.activeCompany.company_name || 'Daily Kharcha')}</h1><p class="sub">Salary Slip · ${esc(data.salary_month)} · ${esc(data.employee_name || '')}</p><table>${rows}</table><p class="foot">Generated by Daily Kharcha. Use your browser's Print → Save as PDF for an A4 copy.</p></body></html>`;
    const w = window.open('', '_blank');
    if (w) { w.document.write(doc); w.document.close(); setTimeout(() => { try { w.print(); } catch (e) {} }, 250); }
    else {
      const url = URL.createObjectURL(new Blob([doc], { type: 'text/html;charset=utf-8' }));
      const a = document.createElement('a'); a.href = url; a.download = 'Daily-Kharcha-Payslip-' + data.salary_month + '.html'; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  }

  /* ---------------- Tax ---------------- */
  async function renderTax(body) {
    const c = ctx(); body.innerHTML = '<div class="dk-card"><div class="dk-section-head"><h3>Tax & Statutory Deductions</h3></div><div id="dkTaxArea" class="dk-empty">Loading…</div></div>';
    const area = $id('dkTaxArea');
    try {
      const { data, error } = await c.client.rpc('finance_summary', { p_company: c.activeCompany.id });
      if (error) throw error;
      const s = data || {}, st = s.statutory || {};
      area.classList.remove('dk-empty');
      area.innerHTML = `<p class="dk-muted">Existing tax features are the statutory deductions recorded on your salary slips (TDS, PF, ESIC). Full investment declarations are not part of the current app.</p>
        <div class="dk-stat-grid"><div class="dk-stat"><small>Latest slip</small><strong>${s.has_slip ? esc(s.salary_month) : '—'}</strong></div><div class="dk-stat"><small>TDS deducted</small><strong>${money(st.tds)}</strong></div><div class="dk-stat"><small>PF</small><strong>${money(st.pf)}</strong></div><div class="dk-stat"><small>ESIC</small><strong>${money(st.esic)}</strong></div></div>`;
    } catch (e) { area.textContent = e.message || 'Unable to load tax details'; }
  }

  /* ---------------- Petty Cash / Advance ---------------- */
  async function uploadAdvanceFile(c, file, prefix) {
    if (!file) return null;
    const safe = String(file.name || 'file').replace(/[^A-Za-z0-9._-]/g, '_').slice(-60);
    const path = `${c.currentUser.id}/${prefix || 'adv'}-${crypto.randomUUID ? crypto.randomUUID() : Date.now()}-${safe}`;
    const { error } = await c.client.storage.from('advance-attachments').upload(path, file, { upsert: false });
    if (error) throw error;
    return path;
  }
  function advanceActionButtons(a, flags) {
    const btns = [];
    if (flags.own) {
      if (a.status === 'draft') btns.push(`<button type="button" class="dk-btn primary small" data-adv-action="submit" data-id="${esc(a.id)}">Submit</button>`);
      if (['draft', 'submitted'].includes(a.status)) btns.push(`<button type="button" class="dk-btn ghost small" data-adv-action="cancel" data-id="${esc(a.id)}">Cancel</button>`);
      if (a.status === 'paid') btns.push(`<button type="button" class="dk-btn primary small" data-adv-action="settle" data-id="${esc(a.id)}" data-amount="${esc(a.amount)}">Submit Settlement</button>`);
    }
    if (flags.canManager && a.status === 'submitted' && !a.is_self) {
      btns.push(`<button type="button" class="dk-btn primary small" data-adv-action="mgr-approve" data-id="${esc(a.id)}">Manager Approve</button>`, `<button type="button" class="dk-btn ghost small" data-adv-action="mgr-reject" data-id="${esc(a.id)}">Reject</button>`);
    }
    if (flags.canFinance && a.status === 'manager_approved' && !a.is_self && FINANCE_ONLY()) {
      btns.push(`<button type="button" class="dk-btn primary small" data-adv-action="fin-approve" data-id="${esc(a.id)}">Finance Approve</button>`, `<button type="button" class="dk-btn ghost small" data-adv-action="fin-reject" data-id="${esc(a.id)}">Reject</button>`);
    }
    if (FINANCE_ONLY() && a.status === 'finance_approved' && !a.is_self) btns.push(`<button type="button" class="dk-btn primary small" data-adv-action="mark-paid" data-id="${esc(a.id)}">Mark Paid</button>`);
    if (FINANCE_ONLY() && a.status === 'settlement_submitted' && !a.is_self) btns.push(`<button type="button" class="dk-btn primary small" data-adv-action="close-settle" data-id="${esc(a.id)}">Close Settlement</button>`, `<button type="button" class="dk-btn ghost small" data-adv-action="reject-settle" data-id="${esc(a.id)}">Reject Settlement</button>`);
    return btns.join(' ');
  }
  async function renderAdvances(body) {
    const c = ctx();
    body.innerHTML = `
      <div class="dk-card" id="dkAdvPolicyCard">
        <div class="dk-section-head"><h3>Petty Cash / Advance</h3><span class="dk-muted" id="dkAdvPolicySummary"></span></div>
        <form id="dkAdvForm" class="dk-form-grid">
          <label>Amount (₹) <input type="number" id="dkAdvAmount" min="1" step="0.01" required></label>
          <label>Needed by <input type="date" id="dkAdvNeeded" required></label>
          <label class="span2">Purpose <input type="text" id="dkAdvPurpose" maxlength="400" required></label>
          <label class="span2">Attachment (optional, image/PDF up to 5 MB) <input type="file" id="dkAdvFile" accept="image/jpeg,image/png,image/webp,application/pdf"></label>
          <div class="span2 dk-row-actions"><button type="submit" class="dk-btn ghost" data-adv-submit="draft">Save Draft</button><button type="submit" class="dk-btn primary" data-adv-submit="submit">Submit Request</button></div>
        </form>
      </div>
      <div class="dk-card"><div class="dk-section-head"><h3>My Advances</h3></div><div id="dkMyAdvList" class="dk-list"><div class="dk-empty">Loading…</div></div></div>
      <div class="dk-card hidden" id="dkSettleCard"><div class="dk-section-head"><h3>Submit Settlement</h3><button type="button" class="dk-btn ghost small" id="dkSettleCancel">Close</button></div>
        <form id="dkSettleForm" class="dk-form-grid">
          <input type="hidden" id="dkSettleAdvId">
          <label>Bills total (₹) <input type="number" id="dkSettleBills" min="0" step="0.01" required></label>
          <label>Balance returned to company (₹) <input type="number" id="dkSettleReturned" min="0" step="0.01" value="0"></label>
          <label>Reimbursement due to you (₹) <input type="number" id="dkSettleReimb" min="0" step="0.01" value="0"></label>
          <label class="span2">Bill attachments (images/PDF) <input type="file" id="dkSettleFiles" multiple accept="image/jpeg,image/png,image/webp,application/pdf"></label>
          <label class="span2">Notes <input type="text" id="dkSettleNotes" maxlength="400"></label>
          <div class="span2"><button type="submit" class="dk-btn primary">Submit Settlement</button></div>
        </form>
      </div>
      <div class="dk-card hidden" id="dkAdvApprovalsCard"><div class="dk-section-head"><h3>Pending Advance Approvals</h3><button type="button" class="dk-btn ghost small" id="dkAdvApprovalsRefresh">Refresh</button></div><div id="dkAdvApprovals" class="dk-list"></div></div>
      <div class="dk-card hidden" id="dkAdvLedgerCard"><div class="dk-section-head"><h3>Finance Ledger</h3><div class="dk-row-actions"><div class="dk-tabs small" id="dkLedgerFilters"><button type="button" class="dk-tab active" data-ledger="all">All</button><button type="button" class="dk-tab" data-ledger="pending">Pending</button><button type="button" class="dk-tab" data-ledger="overdue">Overdue</button></div><button type="button" class="dk-btn ghost small" id="dkLedgerCsv">Export CSV</button></div></div>
        <div class="table-wrap"><table class="dk-table"><thead><tr><th>Employee</th><th>Amount</th><th>Purpose</th><th>Status</th><th>Needed</th><th>Due</th><th>Overdue</th></tr></thead><tbody id="dkLedgerBody"></tbody></table></div>
      </div>
      <div class="dk-card hidden" id="dkAdvPolicyCardEdit"><div class="dk-section-head"><h3>Advance Policy</h3><span class="dk-muted">Finance / HR</span></div>
        <form id="dkAdvPolicyForm" class="dk-form-grid">
          <label>Max advance amount (₹) <input type="number" id="dkPolMax" min="0" step="0.01" required></label>
          <label>Max open advances <input type="number" id="dkPolOpen" min="1" max="20" required></label>
          <label>Settlement due days <input type="number" id="dkPolDue" min="1" max="90" required></label>
          <div class="dk-form-actions"><button type="submit" class="dk-btn primary">Save Policy</button></div>
        </form>
      </div>`;
    bindAdvanceEvents(body);
    await loadAdvancesView();
  }
  function bindAdvanceEvents(body) {
    const c = ctx();
    // New advance form
    const form = $id('dkAdvForm');
    form.onsubmit = async (e) => {
      e.preventDefault();
      const submitNow = e.submitter && e.submitter.dataset.advSubmit === 'submit';
      try {
        let path = null;
        const file = $id('dkAdvFile').files[0];
        if (file) {
          if (file.size > 5 * 1024 * 1024) throw new Error('Attachment must be 5 MB or smaller.');
          path = await uploadAdvanceFile(c, file, 'adv');
        }
        const saved = await c.client.rpc('advance_save_draft', { p_company: c.activeCompany.id, p_id: null, p_amount: Number($id('dkAdvAmount').value), p_purpose: $id('dkAdvPurpose').value.trim(), p_needed_date: $id('dkAdvNeeded').value, p_attachment_path: path });
        if (saved.error) throw saved.error;
        if (submitNow) {
          const sub = await c.client.rpc('advance_submit', { p_advance_id: saved.data.id });
          if (sub.error) throw sub.error;
          toast('Advance request submitted for approval.');
        } else toast('Advance draft saved.');
        form.reset(); loadAdvancesView();
      } catch (err) { toast(err.message || 'Could not save advance', true); }
    };
    $id('dkSettleCancel').onclick = () => $id('dkSettleCard').classList.add('hidden');
    $id('dkSettleForm').onsubmit = async (e) => {
      e.preventDefault();
      const id = $id('dkSettleAdvId').value;
      try {
        const files = Array.from($id('dkSettleFiles').files || []);
        const paths = [];
        for (const f of files) { if (f.size > 5 * 1024 * 1024) throw new Error('Each bill must be 5 MB or smaller.'); paths.push(await uploadAdvanceFile(c, f, 'bill')); }
        const { error } = await c.client.rpc('advance_submit_settlement', {
          p_advance_id: id, p_bills_total: Number($id('dkSettleBills').value) || 0,
          p_balance_returned: Number($id('dkSettleReturned').value) || 0, p_balance_reimbursed: Number($id('dkSettleReimb').value) || 0,
          p_notes: $id('dkSettleNotes').value.trim() || null, p_bill_paths: paths
        });
        if (error) throw error;
        toast('Settlement submitted for Finance review.');
        $id('dkSettleCard').classList.add('hidden'); $id('dkSettleForm').reset(); loadAdvancesView();
      } catch (err) { toast(err.message || 'Settlement failed', true); }
    };
    $id('dkAdvApprovalsRefresh').onclick = loadAdvanceApprovals;
    $id('dkLedgerCsv').onclick = exportLedgerCsv;
    body.querySelectorAll('#dkLedgerFilters [data-ledger]').forEach(b => b.onclick = () => {
      ledgerFilter = b.dataset.ledger;
      body.querySelectorAll('#dkLedgerFilters [data-ledger]').forEach(x => x.classList.toggle('active', x === b));
      renderLedger();
    });
    $id('dkAdvPolicyForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const { error } = await c.client.rpc('advance_policy_save', { p_company: c.activeCompany.id, p_max_advance_amount: Number($id('dkPolMax').value), p_max_open_advances: Number($id('dkPolOpen').value), p_settlement_due_days: Number($id('dkPolDue').value) });
        if (error) throw error; toast('Advance policy saved.'); loadAdvancesView();
      } catch (err) { toast(err.message || 'Policy save failed', true); }
    };
    body.addEventListener('click', handleAdvanceActionClick);
  }
  async function handleAdvanceActionClick(ev) {
    const btn = ev.target.closest('[data-adv-action]');
    if (!btn) return;
    const c = ctx(), id = btn.dataset.id, act = btn.dataset.advAction;
    try {
      let res;
      if (act === 'submit') res = await c.client.rpc('advance_submit', { p_advance_id: id });
      else if (act === 'cancel') res = await c.client.rpc('advance_cancel', { p_advance_id: id });
      else if (act === 'mgr-approve' || act === 'mgr-reject') res = await c.client.rpc('advance_manager_review', { p_advance_id: id, p_approve: act === 'mgr-approve', p_note: act === 'mgr-approve' ? 'Approved by manager' : (prompt('Rejection reason') || 'Rejected') });
      else if (act === 'fin-approve' || act === 'fin-reject') res = await c.client.rpc('advance_finance_review', { p_advance_id: id, p_approve: act === 'fin-approve', p_note: act === 'fin-approve' ? 'Approved by finance' : (prompt('Rejection reason') || 'Rejected') });
      else if (act === 'mark-paid') res = await c.client.rpc('advance_mark_paid', { p_advance_id: id });
      else if (act === 'close-settle') res = await c.client.rpc('advance_close_settlement', { p_advance_id: id, p_approve: true, p_note: 'Settlement verified' });
      else if (act === 'reject-settle') res = await c.client.rpc('advance_close_settlement', { p_advance_id: id, p_approve: false, p_note: prompt('Reason for rejecting settlement') || 'Rejected' });
      else if (act === 'settle') {
        $id('dkSettleAdvId').value = id; $id('dkSettleCard').classList.remove('hidden');
        $id('dkSettleCard').scrollIntoView({ behavior: 'smooth', block: 'center' }); return;
      }
      if (res && res.error) throw res.error;
      toast('Done.'); loadAdvancesView();
    } catch (err) { toast(err.message || 'Action failed', true); }
  }
  async function loadAdvancesView() {
    const c = ctx();
    try {
      const polRes = await c.client.rpc('advance_policy_get', { p_company: c.activeCompany.id });
      advancePolicy = polRes.error ? null : polRes.data;
      if (advancePolicy && $id('dkAdvPolicySummary')) $id('dkAdvPolicySummary').textContent = `Limit ${money(advancePolicy.max_advance_amount)} · ${advancePolicy.max_open_advances} open · settle in ${advancePolicy.settlement_due_days} days`;
      if ($id('dkAdvPolicyCardEdit')) $id('dkAdvPolicyCardEdit').classList.toggle('hidden', !FINANCE_ONLY());
      if (FINANCE_ONLY() && advancePolicy) { $id('dkPolMax').value = advancePolicy.max_advance_amount; $id('dkPolOpen').value = advancePolicy.max_open_advances; $id('dkPolDue').value = advancePolicy.settlement_due_days; }
    } catch (e) {}
    // My advances
    try {
      const { data, error } = await c.client.rpc('my_advances', { p_company: c.activeCompany.id });
      if (error) throw error;
      const rows = Array.isArray(data) ? data : [];
      const list = $id('dkMyAdvList');
      if (list) list.innerHTML = rows.map(a => `<div class="dk-list-row ${a.is_overdue ? 'dk-overdue' : ''}"><div><strong>${money(a.amount)}</strong> · ${esc(statusLabel(a.status))} <span class="dk-muted">${esc(a.purpose)}${a.needed_date ? ' · needed ' + esc(a.needed_date) : ''}${a.settlement_due_date ? ' · settle by ' + esc(a.settlement_due_date) : ''}</span>${a.is_overdue ? ` <span class="dk-chip status-overdue">Overdue ${esc(a.overdue_days)}d — settle before new request</span>` : ''}</div><div class="dk-row-actions">${advanceActionButtons(a, { own: true })}</div></div>`).join('') || '<div class="dk-empty">No advances yet.</div>';
    } catch (e) { if ($id('dkMyAdvList')) $id('dkMyAdvList').innerHTML = '<div class="dk-empty">' + esc(e.message || 'Unable to load advances') + '</div>'; }
    // Approvals queue (manager/finance)
    if (MANAGER()) { $id('dkAdvApprovalsCard').classList.remove('hidden'); loadAdvanceApprovals(); }
    // Ledger (finance)
    if (FINANCE_ONLY()) { $id('dkAdvLedgerCard').classList.remove('hidden'); loadLedger(); }
  }
  async function loadAdvanceApprovals() {
    const c = ctx(), box = $id('dkAdvApprovals');
    if (!box) return;
    box.innerHTML = '<div class="dk-empty">Loading…</div>';
    try {
      const { data, error } = await c.client.rpc('advance_pending_approvals', { p_company: c.activeCompany.id });
      if (error) throw error;
      const rows = Array.isArray(data) ? data : [];
      box.innerHTML = rows.map(a => `<div class="dk-list-row"><div><strong>${esc(a.employee_name || 'Employee')}</strong> · ${money(a.amount)} · ${esc(statusLabel(a.status))}<span class="dk-muted">${esc(a.purpose)}${a.settlement_due_date ? ' · due ' + esc(a.settlement_due_date) : ''}</span></div><div class="dk-row-actions">${advanceActionButtons(a, { canManager: true, canFinance: true })}</div></div>`).join('') || '<div class="dk-empty">No pending advance actions.</div>';
    } catch (e) { box.innerHTML = '<div class="dk-empty">' + esc(e.message || 'Unable to load approvals') + '</div>'; }
  }
  async function loadLedger() {
    const c = ctx();
    try {
      const { data, error } = await c.client.rpc('advance_ledger', { p_company: c.activeCompany.id });
      if (error) throw error;
      ledgerRows = Array.isArray(data) ? data : [];
      renderLedger();
    } catch (e) { if ($id('dkLedgerBody')) $id('dkLedgerBody').innerHTML = '<tr><td colspan="7" class="dk-empty">' + esc(e.message || 'Unable to load ledger') + '</td></tr>'; }
  }
  function renderLedger() {
    const body = $id('dkLedgerBody'); if (!body) return;
    const pendingStatuses = ['submitted', 'manager_approved', 'finance_approved', 'paid', 'settlement_submitted'];
    const rows = ledgerRows.filter(r => ledgerFilter === 'all' ? true : ledgerFilter === 'overdue' ? r.is_overdue : pendingStatuses.includes(r.status));
    body.innerHTML = rows.map(a => `<tr class="${a.is_overdue ? 'dk-row-overdue' : ''}"><td>${esc(a.employee_name || '')}</td><td>${money(a.amount)}</td><td>${esc(a.purpose)}</td><td><span class="dk-chip status-${esc(a.status)}">${esc(statusLabel(a.status))}</span></td><td>${esc(a.needed_date || '—')}</td><td>${esc(a.settlement_due_date || '—')}</td><td>${a.is_overdue ? esc(a.overdue_days) + ' d' : '—'}</td></tr>`).join('') || '<tr><td colspan="7" class="dk-empty">No advance records.</td></tr>';
  }
  function exportLedgerCsv() {
    const pendingStatuses = ['submitted', 'manager_approved', 'finance_approved', 'paid', 'settlement_submitted'];
    const rows = ledgerRows.filter(r => ledgerFilter === 'all' ? true : ledgerFilter === 'overdue' ? r.is_overdue : pendingStatuses.includes(r.status));
    const cols = ['employee_name', 'amount', 'purpose', 'status', 'needed_date', 'settlement_due_date', 'is_overdue', 'overdue_days', 'settlement_bills_total', 'settlement_returned', 'settlement_reimbursed', 'created_at'];
    const csv = '﻿' + [cols.map(csvCell).join(','), ...rows.map(r => cols.map(k => csvCell(r[k])).join(','))].join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = 'advance-ledger-' + localDate() + '.csv'; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  if (window.DKShell && window.DKShell.register) {
    window.DKShell.register({
      afterTab(tab) {
        if (tab === 'finance') { buildTab(); }
        if (tab === 'salary' && window.DKFinance) { /* handled by beforeTab */ }
      }
    });
  }
  // Init tab shell early so the moved salary editor is ready
  if (document.readyState !== 'loading') buildTab(); else document.addEventListener('DOMContentLoaded', buildTab);

  window.DKFinance = {
    get currentSubtab() { return currentSub; },
    open, onShow, buildTab, render
  };
})();
