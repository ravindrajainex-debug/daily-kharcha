self.onmessage = async function (event) {
  try {
    importScripts(
      'https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js'
    );

    const { rows, headerRow } = event.data;

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Daily Kharcha';

    const sheet = workbook.addWorksheet('Orders Report');

    rows.forEach(values => {
      sheet.addRow(values);
    });

    sheet.columns.forEach(column => {
      let width = 12;

      column.eachCell({ includeEmpty: false }, cell => {
        width = Math.max(
          width,
          String(cell.value ?? '').length + 3
        );
      });

      column.width = Math.min(width, 45);
    });

    sheet.eachRow((row, rowNumber) => {
      row.eachCell(cell => {
        cell.alignment = {
          vertical: 'middle',
          wrapText: true
        };

        if (rowNumber === headerRow) {
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FF173B32' }
          };

          cell.font = {
            bold: true,
            color: { argb: 'FFFFFFFF' }
          };
        } else if (rowNumber < headerRow) {
          cell.font = {
            bold: true,
            color: { argb: 'FF173B32' }
          };
        } else {
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: {
              argb: rowNumber % 2 === 0
                ? 'FFF0F7F4'
                : 'FFFFFFFF'
            }
          };
        }
      });
    });

    sheet.views = [
      { state: 'frozen', ySplit: headerRow }
    ];

    const buffer = await workbook.xlsx.writeBuffer();

    self.postMessage({
      success: true,
      buffer: buffer
    });

  } catch (error) {
    self.postMessage({
      success: false,
      error: error.message
    });
  }
};
