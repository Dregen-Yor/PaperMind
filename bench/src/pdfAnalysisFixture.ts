import type { PdfLabels } from './pdfAnalysisMetrics'

/** Two instances of one bitmap, a shared legend and a separate caption. Page 2 is a negative. */
export function examplePaper() {
  const draw = (x: number, y: number, text: string) => `BT /F1 12 Tf ${x} ${y} Td (${text}) Tj ET`
  const stream = (content: string, fields = '') => `<< ${fields} /Length ${content.length} >>\nstream\n${content}\nendstream`
  const page = (id: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 700]
    /Resources << /Font << /F1 5 0 R >> /XObject << /I 6 0 R >> >> /Contents ${id} 0 R >>`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>', page(7), page(8),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    stream('0000000000OOOOOOOOOO'.repeat(80), '/Type /XObject /Subtype /Image /Width 40 /Height 40 /ColorSpace /DeviceGray /BitsPerComponent 8'),
    stream([
      draw(40, 610, 'We compare both groups in Fig. 1.'),
      'q 90 0 0 90 40 510 cm /I Do Q', 'q 90 0 0 90 140 510 cm /I Do Q',
      '1 w 40 500 m 60 500 l S', draw(65, 495, 'Group A'), draw(150, 495, 'Group B'),
      draw(40, 476, 'Figure 1: Comparison of two groups.'),
      draw(270, 560, 'Independent text in column two.'),
    ].join('\n')),
    stream([draw(40, 610, 'Discussion'), draw(40, 580, 'This page contains no illustrations.')].join('\n')),
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((value, i) => {
    const start = pdf.length
    pdf += `${i + 1} 0 obj\n${value}\nendobj\n`
    return String(start).padStart(10, '0') + ' 00000 n \n'
  })
  const start = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  return new TextEncoder().encode(pdf)
}

export function exampleLabels(sourceSha256: string): PdfLabels {
  return { sourceSha256, pages: [
    { page: 0, targets: [{
      kind: 'figure', box: { x: .08, y: .142, width: .38, height: .156 }, crop: [80, 142, 460, 298],
      keep: [{ x: .081, y: .144, width: .378, height: .126 }, { x: .13, y: .284, width: .25, height: .008 }],
      avoid: [{ x: .08, y: .118, width: .34, height: .013 }, { x: .08, y: .307, width: .36, height: .015 }],
    }] },
    { page: 1, targets: [] },
  ] }
}
