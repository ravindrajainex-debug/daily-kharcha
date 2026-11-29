self.onmessage = async function(event) {
 try {
  importScripts('https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js');
  const {rows,headerRow}=event.data;
  const workbook=new ExcelJS.Workbook();
  workbook.creator='Daily Kharcha';
  const summary=workbook.addWorksheet('Sales Summary');
  const sheet=workbook.addWorksheet('Order Details');
  const data=rows.slice(headerRow);
  const accepted=data.filter(r=>r[13]==='Accepted');
  const sum=(list,i)=>Math.round(list.reduce((a,r)=>a+(Number(r[i])||0),0)*100)/100;
  summary.mergeCells('A1:B1');summary.getCell('A1').value='DAILY KHARCHA | Orders & Sales';
  summary.addRows(rows.slice(0,headerRow-1).filter(r=>r.length));
  summary.addRows([['Accepted Sales (Excl. GST)',sum(accepted,8)],['Accepted Sales (Incl. GST)',sum(accepted,9)],['Rejected Order Value (Incl. GST)',sum(data.filter(r=>r[13]==='Rejected'),9)]]);
  summary.columns=[{width:43},{width:30}];
  summary.eachRow((r,n)=>{r.height=24;r.eachCell(c=>{c.font={bold:n===1||c.col===1,color:{argb:n===1?'FFFFFFFF':'FF173B32'}};c.fill={type:'pattern',pattern:'solid',fgColor:{argb:n===1?'FF173B32':n%2===0?'FFF0F7F4':'FFFFFFFF'}};c.alignment={vertical:'middle',wrapText:true};});if(/Amount|Value|Sales/.test(String(r.getCell(1).value)))r.getCell(2).numFmt='"₹"#,##0.00';});
  sheet.addRow(rows[headerRow-1]);sheet.addRows(data);
  const widths=[22,30,25,24,10,16,12,14,23,23,25,16,18,15,24,25,45,30];
  sheet.columns=widths.map(width=>({width}));
  sheet.eachRow((r,n)=>{
   r.height=n===1?34:32;
   r.eachCell({includeEmpty:true},c=>{
    c.alignment={vertical:'middle',wrapText:true};
    c.fill={type:'pattern',pattern:'solid',fgColor:{argb:n===1?'FF173B32':n%2===0?'FFF0F7F4':'FFFFFFFF'}};
    if(n===1)c.font={bold:true,color:{argb:'FFFFFFFF'}};
    else {
     if([6,9,10].includes(c.col))c.numFmt='"₹"#,##0.00';
     if(c.col===11){c.value=String(c.value??'');c.numFmt='@';}
     if([12,13].includes(c.col)&&/^\d{4}-\d{2}-\d{2}$/.test(String(c.value))){c.value=new Date(c.value+'T00:00:00Z');c.numFmt='dd-mm-yyyy';}
     if(c.col===14){const color={Accepted:'FF16803D',Pending:'FFA66B00',Rejected:'FFC52D39'}[c.value];if(color)c.font={bold:true,color:{argb:color}};}
    }
   });
   if(n>1)r.height=Math.max(32,...r.values.slice(1).map((v,i)=>Math.ceil(String(v??'').length/Math.max(8,widths[i]-3))*16));
  });
  sheet.autoFilter={from:'A1',to:'R'+sheet.rowCount};
  sheet.views=[{state:'frozen',ySplit:1}];
  for(const s of [summary,sheet]){s.pageSetup={paperSize:9,orientation:'landscape',fitToPage:true,fitToWidth:1,fitToHeight:0};}
  sheet.pageSetup.printTitlesRow='1:1';
  const buffer=await workbook.xlsx.writeBuffer();
  self.postMessage({success:true,buffer});
 }catch(error){self.postMessage({success:false,error:error.message});}
};
