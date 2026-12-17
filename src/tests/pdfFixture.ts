// ASCII fixture with real cross-reference offsets so corruption tests exercise the parser.
export function pdfFixture(label = 'sample', pages = 1, info = '', stream = '') {
  let data = '%PDF-1.7\n%' + label + '\n'
  const offsets = []
  for (const body of ['<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages} /Kids [${pages ? '3 0 R' : ''}] >>`,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] ${stream ? '/Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R' : ''} >>`,
    `<< ${info} >>`,
    ...(stream ? ['<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`] : []),
  ]) {
    offsets.push(data.length)
    data += `${offsets.length} 0 obj\n${body}\nendobj\n`
  }
  const start = data.length
  data += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) data += String(offset).padStart(10, '0') + ' 00000 n \n'
  return Buffer.from(data + `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${start}\n%%EOF`)
}
